import { fsyncSync, readFileSync, unlinkSync, writeSync } from 'node:fs'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { createUserMessage, type LlmCallConfig, type TokenUsage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import {
  SCHEMA,
  assertDecisionArtifact,
  canonicalJson,
  countCl100kTokens,
  makeEnvelope,
  sha256Text,
  type CanonicalEventEnvelope,
  type DecisionArtifact,
  type RequestRef,
} from '@memlifter/core'

export const name = '@memlifter/dsh-exposure'
export const inject = ['agents', 'sessions']

export interface Config {
  decisionArtifactPath: string
  sidecarFd: number
  totalTokenBudget: number
  modelOutputCap: number
}

export const Config: z<Config> = z.object({
  decisionArtifactPath: z.string().required(),
  sidecarFd: z.number().step(1).min(3).default(3),
  totalTokenBudget: z.number().step(1).min(1).default(65536),
  modelOutputCap: z.number().step(1).min(1).required(),
})

declare module '@deepseek-ai/cordis' {
  interface Context {
    memlifterExposure: ExposureService
  }
}

interface ObservedMessage {
  sessionId: string
  seq: number
  messageId: string
}

interface SessionState {
  agent: Agent
  usedTokens: number
  delivered: boolean
  pendingMessageId?: string
  observed?: ObservedMessage
  requestOrdinal: number
  attempts: Map<string, number>
  unexpectedRetry: boolean
  terminalWritten: boolean
}

class SidecarWriter {
  #seq = 0

  constructor(private readonly fd: number, private readonly runId: string) {}

  append(eventType: string, payload: Record<string, unknown>, durable: boolean): CanonicalEventEnvelope {
    const envelope = makeEnvelope(this.runId, this.#seq, eventType, {
      kind: 'memlifter',
      uri: 'artifact://run/memlifter-events.jsonl',
      source_seq: this.#seq,
    }, payload)
    const row = Buffer.from(`${canonicalJson(envelope)}\n`, 'utf8')
    let offset = 0
    while (offset < row.length) offset += writeSync(this.fd, row, offset, row.length - offset)
    this.#seq += 1
    if (durable) fsyncSync(this.fd)
    return envelope
  }
}

function usageTokens(usage: TokenUsage): number {
  return usage.inputTokens
    + (usage.cacheReadTokens ?? 0)
    + (usage.cacheWriteTokens ?? 0)
    + usage.outputTokens
}

function eventCoordinates(event: SessionEvent): { turn?: number; step?: number } {
  const data = event.data as { turn?: unknown; step?: unknown }
  return {
    ...(typeof data.turn === 'number' ? { turn: data.turn } : {}),
    ...(typeof data.step === 'number' ? { step: data.step } : {}),
  }
}

export function previousStepCompletedWithTool(events: readonly SessionEvent[], turn: number, step: number): boolean {
  if (step <= 0) return false
  const previous = step - 1
  let sawResult = false
  let sawEnd = false
  for (const event of events) {
    const coordinates = eventCoordinates(event)
    if (coordinates.turn !== turn || coordinates.step !== previous) continue
    if (event.type === 'tool/result') sawResult = true
    if (event.type === 'step/end') sawEnd = true
  }
  return sawResult && sawEnd
}

function loadDecision(path: string): DecisionArtifact {
  const raw = readFileSync(path, 'utf8')
  const parsed: unknown = JSON.parse(raw)
  assertDecisionArtifact(parsed)
  if (sha256Text(parsed.content) !== parsed.content_sha256) throw new Error('DecisionArtifact content hash mismatch')
  if (countCl100kTokens(parsed.content) !== parsed.token_count) throw new Error('DecisionArtifact token count mismatch')
  unlinkSync(path)
  return parsed
}

function stripForbiddenRequestFields(config: LlmCallConfig): LlmCallConfig {
  const mutable = { ...config } as LlmCallConfig & Record<string, unknown>
  for (const key of ['reasoningEffort', 'thinking', 'topP', 'stop']) delete mutable[key]
  return mutable
}

export class ExposureService extends Service {
  static inject = inject
  static Config = Config

  readonly #decision: DecisionArtifact
  readonly #writer: SidecarWriter
  readonly #states = new Map<string, SessionState>()

  constructor(ctx: Context, readonly config: Config) {
    super(ctx, 'memlifterExposure')
    this.#decision = loadDecision(config.decisionArtifactPath)
    this.#writer = new SidecarWriter(config.sidecarFd, this.#decision.run_id)
    this.#writer.append('decision', { decision: this.#decision }, true)

    ctx.on('agent/created', ({ agent }) => {
      if (this.#states.size > 0 && !this.#states.has(String(agent.id))) {
        throw new Error('memlifter-exposure permits exactly one Agent per formal run')
      }
      this.#states.set(String(agent.id), {
        agent,
        usedTokens: 0,
        delivered: false,
        requestOrdinal: 0,
        attempts: new Map(),
        unexpectedRetry: false,
        terminalWritten: false,
      })
    })

    ctx.on('agent/pre-step', async ({ agent, turn, step }, next): Promise<PreStepDecision> => {
      const state = this.#state(agent)
      if (state.usedTokens >= config.totalTokenBudget) {
        this.#writer.append('budget_exhausted', {
          session_id: String(agent.id),
          turn,
          step,
          used_tokens: state.usedTokens,
          budget_overshoot_tokens: Math.max(0, state.usedTokens - config.totalTokenBudget),
        }, true)
        return { kind: 'reject' }
      }
      const downstream = await next()
      if (downstream.kind !== 'enter' || state.delivered || state.pendingMessageId !== undefined) return downstream
      if (!previousStepCompletedWithTool(agent.session.events, turn, step)) return downstream
      const message = createUserMessage({
        content: [{ type: 'text', text: this.#decision.content }],
        source: { kind: 'plugin', plugin: 'memlifter-exposure' },
      })
      state.pendingMessageId = String(message.id)
      this.#writer.append('exposure_injected', {
        decision_id: this.#decision.decision_id,
        session_id: String(agent.id),
        turn,
        step,
        message_id: String(message.id),
        batch_position: downstream.messages.length,
        content_sha256: this.#decision.content_sha256,
      }, false)
      return { kind: 'enter', messages: [...downstream.messages, message] }
    })

    ctx.on('agent/request', async ({ agent, turn, step }, next): Promise<LlmCallConfig> => {
      const state = this.#state(agent)
      const key = `${turn}:${step}`
      const attempt = (state.attempts.get(key) ?? 0) + 1
      state.attempts.set(key, attempt)
      if (attempt > 1) state.unexpectedRetry = true
      state.requestOrdinal += 1
      const requestRef: RequestRef = { session_id: String(agent.id), turn, step, attempt }
      this.#writer.append('request_started', {
        request_ordinal: state.requestOrdinal,
        request_ref: requestRef,
      }, false)
      const downstream = stripForbiddenRequestFields(await next())
      const remaining = config.totalTokenBudget - state.usedTokens
      if (remaining <= 0) throw new Error('model request reached after token budget exhaustion')
      return {
        ...downstream,
        maxTokens: Math.min(config.modelOutputCap, remaining),
        temperature: 0,
      }
    })

    ctx.on('session/event', (session, event) => this.#observeSessionEvent(session, event))

    ctx.on('agent/disposed', ({ agent }) => this.#writeTerminal(agent))
  }

  #state(agent: Agent): SessionState {
    const state = this.#states.get(String(agent.id))
    if (state === undefined) throw new Error(`memlifter-exposure did not observe agent creation for ${String(agent.id)}`)
    return state
  }

  #observeSessionEvent(session: Session, event: SessionEvent): void {
    const state = this.#states.get(String(session.id))
    if (state === undefined) return
    if (event.type === 'assistant/message') {
      const usage = (event.data as { usage?: TokenUsage }).usage
      if (usage !== undefined) {
        const tokens = usageTokens(usage)
        state.usedTokens += tokens
        this.#writer.append('usage', {
          session_id: String(session.id),
          dsh_seq: event.seq,
          usage,
          usage_tokens: tokens,
          cumulative_tokens: state.usedTokens,
        }, false)
      }
    }
    if (event.type === 'user/message' && state.pendingMessageId !== undefined && state.observed === undefined) {
      const message = event.data as UserMessage
      if (String(message.id) === state.pendingMessageId) {
        state.observed = { sessionId: String(session.id), seq: event.seq, messageId: String(message.id) }
        state.delivered = true
        this.#writer.append('exposure_observed', {
          decision_id: this.#decision.decision_id,
          arm: this.#decision.arm,
          delivered: true,
          delivery: this.#decision.delivery,
          authority: this.#decision.authority,
          slot: this.#decision.slot,
          token_count: this.#decision.token_count,
          content_sha256: this.#decision.content_sha256,
          session_id: state.observed.sessionId,
          dsh_seq: state.observed.seq,
          message_id: state.observed.messageId,
        }, true)
      }
    }
    // Headless DSH does not dispose its Agent scope before process exit. A persisted
    // turn/end is the durable normal terminal boundary; agent/disposed remains the
    // fallback for abort/disposal paths. #writeTerminal is idempotent.
    if (event.type === 'turn/end') this.#writeTerminal(state.agent)
  }

  #writeTerminal(agent: Agent): void {
    const state = this.#states.get(String(agent.id))
    if (state === undefined || state.terminalWritten) return
    state.terminalWritten = true
    this.#writer.append('plugin_terminal', {
      schema_version: SCHEMA.terminal,
      session_id: String(agent.id),
      delivered: state.delivered,
      ...(!state.delivered ? { reason: 'slot_not_reached' } : {}),
      cumulative_tokens: state.usedTokens,
      budget_overshoot_tokens: Math.max(0, state.usedTokens - this.config.totalTokenBudget),
      unexpected_retry: state.unexpectedRetry,
    }, true)
  }
}

export default ExposureService
