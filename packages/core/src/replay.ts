import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import {
  assertCanonicalEvent,
  assertDecisionArtifact,
  assertExposureReceipt,
  assertManifest,
} from './contracts.js'
import { canonicalHash, canonicalJson, makeEnvelope, sha256Text, verifyEnvelopeHash, withoutVolatileFields } from './canonical.js'
import { countCl100kTokens } from './fixtures.js'
import { readStrictJsonl } from './jsonl.js'
import {
  SCHEMA,
  type CanonicalEventEnvelope,
  type DecisionArtifact,
  type ExperimentManifest,
  type ExposureReceipt,
  type RelayCapture,
  type RequestRef,
  type TerminalArtifact,
} from './types.js'

export const RUN_FILES = {
  manifest: 'manifest.json',
  decision: 'decision-artifact.json',
  dsh: 'raw/dsh-session.jsonl',
  sidecar: 'raw/memlifter-events.jsonl',
  relay: 'raw/relay-capture.jsonl',
  pier: 'raw/pier-trial.json',
  verifier: 'raw/verifier.json',
  terminal: 'raw/terminal.json',
  security: 'raw/security-probe.json',
} as const

interface DshHeader {
  type: 'session'
  version: number
  id: string
  [key: string]: unknown
}

interface DshEvent {
  seq: number
  type: string
  data: Record<string, unknown>
  [key: string]: unknown
}

interface ExposureObservation {
  decision_id: string
  delivered: true
  session_id: string
  dsh_seq: number
  message_id: string
  content_sha256: string
}

export interface CheckpointRow {
  checkpoint: 'post_tool_step' | 'exposure' | 'agent_terminal' | 'verifier_terminal'
  canonical_seq: number
  event_hash: string
  source_uri: string
}

export interface CheckpointTable {
  schema_version: 'memlifter.checkpoint-table.v0.1'
  run_id: string
  rows: CheckpointRow[]
}

export interface OutcomeTable {
  schema_version: 'memlifter.outcome-table.v0.1'
  run_id: string
  logical_unit_id: string
  task_id: string
  arm: 'control' | 'treatment'
  agent_exit_code: number | null
  termination: TerminalArtifact['termination']
  commit_created: boolean
  git_head: string | null
  git_status_porcelain: string
  verifier_reward: number | null
  tokens: number
  calls: number
  wall_time_ms: number
  budget_overshoot_tokens: number
  unexpected_retry: boolean
  slot_delivered: boolean
  infrastructure_valid: boolean
  infrastructure_failures: string[]
}

export interface ReplayResult {
  run_id: string
  manifest: ExperimentManifest
  decision: DecisionArtifact
  exposure: ExposureReceipt
  canonical_events: CanonicalEventEnvelope[]
  checkpoints: CheckpointTable
  outcome: OutcomeTable
  hashes: {
    canonical_event_hash: string
    checkpoint_table_hash: string
    outcome_table_hash: string
  }
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T
}

function assertObject(value: unknown, name: string): asserts value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${name} must be a JSON object`)
}

function readDsh(path: string): { header: DshHeader; events: DshEvent[] } {
  const parsed = readStrictJsonl<unknown>(path)
  if (parsed.torn_tail) throw new Error(`${path}: torn final line marks the run incomplete`)
  const [rawHeader, ...rawEvents] = parsed.records
  assertObject(rawHeader, 'DSH session header')
  if (rawHeader.type !== 'session' || typeof rawHeader.version !== 'number' || typeof rawHeader.id !== 'string') {
    throw new Error(`${path}: first line is not a supported DSH session header`)
  }
  const events = rawEvents.map((value, index) => {
    assertObject(value, `DSH event ${index}`)
    if (value.seq !== undefined && value.seq !== index) throw new Error(`${path}: DSH seq gap (expected ${index}, got ${String(value.seq)})`)
    if (typeof value.type !== 'string') throw new Error(`${path}: DSH event ${index} has no type`)
    assertObject(value.data, `DSH event ${index} data`)
    return { ...value, seq: index } as unknown as DshEvent
  })
  return { header: rawHeader as DshHeader, events }
}

function readSidecar(path: string, runId: string): CanonicalEventEnvelope[] {
  const parsed = readStrictJsonl<unknown>(path)
  if (parsed.torn_tail) throw new Error(`${path}: torn final line marks the run incomplete`)
  return parsed.records.map((value, index) => {
    assertCanonicalEvent(value)
    if (value.run_id !== runId) throw new Error(`${path}: event ${index} has a foreign run_id`)
    if (value.seq !== index) throw new Error(`${path}: sidecar seq gap (expected ${index}, got ${value.seq})`)
    if (!verifyEnvelopeHash(value)) throw new Error(`${path}: sidecar event ${index} hash mismatch`)
    return value
  })
}

function readRelay(path: string, runId: string): RelayCapture[] {
  const parsed = readStrictJsonl<unknown>(path)
  if (parsed.torn_tail) throw new Error(`${path}: torn final line marks the run incomplete`)
  return parsed.records.map((value, index) => {
    assertObject(value, `relay capture ${index}`)
    if (value.schema_version !== SCHEMA.relayCapture || value.run_id !== runId) {
      throw new Error(`${path}: relay capture ${index} has the wrong contract or run_id`)
    }
    if (value.request_ordinal !== index + 1) {
      throw new Error(`${path}: relay request ordinal gap (expected ${index + 1}, got ${String(value.request_ordinal)})`)
    }
    assertObject(value.request, `relay capture ${index} request`)
    if (canonicalHash(value.request) !== value.request_sha256) throw new Error(`${path}: relay request ${index + 1} hash mismatch`)
    if (value.method !== 'POST' || value.path !== '/v1/chat/completions'
      || value.inbound_authorization_present !== true || value.upstream_authorization_redacted !== true) {
      throw new Error(`${path}: relay capture ${index} violates the trusted-relay contract`)
    }
    return value as unknown as RelayCapture
  })
}

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize)
  if (typeof value !== 'object' || value === null) {
    if (typeof value === 'string' && value.startsWith('file://')) {
      const path = new URL(value).pathname
      return `artifact://host-path/${basename(path)}`
    }
    if (typeof value === 'string' && (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith('/'))) {
      return `artifact://absolute-path/${basename(value.replaceAll('\\', '/')) || 'root'}`
    }
    return value
  }
  const output: Record<string, unknown> = {}
  for (const [key, member] of Object.entries(value)) {
    if ([
      'time', 'timestamp', 'generated_at', 'created_at', 'received_at', 'started_at', 'ended_at', 'updated_at',
      'generatedAt', 'createdAt', 'receivedAt', 'startedAt', 'endedAt', 'updatedAt',
    ].includes(key)) continue
    output[key] = normalize(member)
  }
  return output
}

function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(item => {
    if (typeof item !== 'object' || item === null) return ''
    const block = item as { type?: unknown; text?: unknown }
    return block.type === 'text' && typeof block.text === 'string' ? block.text : ''
  }).join('')
}

function requestContainsContent(request: Record<string, unknown>, content: string): boolean {
  if (!Array.isArray(request.messages)) return false
  return request.messages.some(message => {
    if (typeof message !== 'object' || message === null) return false
    const shaped = message as { role?: unknown; content?: unknown }
    return shaped.role === 'user' && textFromContent(shaped.content) === content
  })
}

function dshMessageAt(events: DshEvent[], seq: number): { id: string; content: string } {
  const event = events[seq]
  if (event === undefined || event.type !== 'user/message') throw new Error(`exposure dsh_seq ${seq} is not a DSH user/message`)
  const id = event.data.id
  if (typeof id !== 'string') throw new Error(`DSH user/message ${seq} has no id`)
  const source = event.data.source
  assertObject(source, `DSH user/message ${seq} source`)
  if (source.kind !== 'plugin' || source.plugin !== 'memlifter-exposure') {
    throw new Error(`DSH user/message ${seq} is not owned by memlifter-exposure`)
  }
  return { id, content: textFromContent(event.data.content) }
}

function requestRefs(sidecar: CanonicalEventEnvelope[]): Map<number, RequestRef> {
  const map = new Map<number, RequestRef>()
  for (const event of sidecar) {
    if (event.event_type !== 'request_started') continue
    const ordinal = event.payload.request_ordinal
    const ref = event.payload.request_ref
    if (!Number.isInteger(ordinal) || Number(ordinal) < 1) throw new Error('request_started has an invalid request_ordinal')
    assertObject(ref, 'request_started request_ref')
    if (typeof ref.session_id !== 'string' || !Number.isInteger(ref.turn) || !Number.isInteger(ref.step) || !Number.isInteger(ref.attempt)) {
      throw new Error('request_started has an invalid request_ref')
    }
    if (map.has(ordinal as number)) throw new Error(`duplicate request_started ordinal ${String(ordinal)}`)
    map.set(ordinal as number, ref as unknown as RequestRef)
  }
  return map
}

function assertDecisionAgainstManifest(manifest: ExperimentManifest, decision: DecisionArtifact): void {
  const units = manifest.logical_units.filter(unit => unit.logical_unit_id === decision.logical_unit_id)
  if (units.length !== 1 || units[0]?.task_id !== decision.task_id || units[0]?.arm !== decision.arm) {
    throw new Error('decision does not match exactly one frozen logical unit')
  }
  const fixtures = manifest.fixtures.filter(fixture => fixture.task_id === decision.task_id && fixture.arm === decision.arm)
  if (fixtures.length !== 1 || fixtures[0]?.content_sha256 !== decision.content_sha256
    || fixtures[0]?.token_count !== decision.token_count
    || fixtures[0]?.uri !== `artifact://fixtures/${decision.task_id}.${decision.arm}.txt`) {
    throw new Error('decision does not match exactly one frozen fixture')
  }
  const fixtureSetHash = canonicalHash(manifest.fixtures.map(fixture => ({
    ...fixture,
    renderer: 'memlifter-advisory-card@0.1.0',
    tokenizer: 'cl100k_base',
  })))
  if (fixtureSetHash !== manifest.fixture_set_hash) throw new Error('manifest fixture-set hash mismatch')
  if (countCl100kTokens(decision.content) !== decision.token_count) throw new Error('decision token count mismatch')
}

function assertLedger(
  manifest: ExperimentManifest,
  dsh: { header: DshHeader; events: DshEvent[] },
  sidecar: CanonicalEventEnvelope[],
  relay: RelayCapture[],
  terminal: TerminalArtifact,
): number {
  const refs = requestRefs(sidecar)
  let cumulative = 0
  let requests = 0
  let usages = 0
  const attempts = new Map<string, number>()
  for (const event of sidecar) {
    if (event.event_type === 'request_started') {
      requests += 1
      const ordinal = Number(event.payload.request_ordinal)
      if (ordinal !== requests) throw new Error(`sidecar request ordinal gap at ${requests}`)
      const ref = refs.get(ordinal)
      if (ref === undefined || ref.session_id !== dsh.header.id) throw new Error(`request ${ordinal} has a foreign DSH session`)
      const key = `${ref.turn}:${ref.step}`
      const expectedAttempt = (attempts.get(key) ?? 0) + 1
      if (ref.attempt !== expectedAttempt) throw new Error(`request ${ordinal} has a non-contiguous attempt number`)
      attempts.set(key, expectedAttempt)
      if (cumulative >= manifest.budgets.total_model_tokens) throw new Error('model request occurred after budget exhaustion')
      const capture = relay[ordinal - 1]
      if (capture === undefined) continue
      const expectedMax = Math.min(manifest.gateway.max_output_tokens, manifest.budgets.total_model_tokens - cumulative)
      if (capture.request.max_tokens !== expectedMax) throw new Error(`relay request ${ordinal} has the wrong remaining-budget output cap`)
    }
    if (event.event_type === 'usage') {
      usages += 1
      if (event.payload.session_id !== dsh.header.id) throw new Error(`usage ${usages} has a foreign DSH session`)
      const usage = event.payload.usage
      assertObject(usage, `usage ${usages}`)
      const input = Number(usage.inputTokens)
      const cacheRead = Number(usage.cacheReadTokens ?? 0)
      const cacheWrite = Number(usage.cacheWriteTokens ?? 0)
      const output = Number(usage.outputTokens)
      if (![input, cacheRead, cacheWrite, output].every(value => Number.isSafeInteger(value) && value >= 0)) {
        throw new Error(`usage ${usages} has invalid disjoint token buckets`)
      }
      const tokens = input + cacheRead + cacheWrite + output
      cumulative += tokens
      if (event.payload.usage_tokens !== tokens || event.payload.cumulative_tokens !== cumulative) {
        throw new Error(`usage ${usages} does not match cumulative disjoint accounting`)
      }
    }
  }
  for (const capture of relay) {
    if (capture.upstream_hostname !== manifest.gateway.upstream_hostname) throw new Error('relay capture has a foreign upstream hostname')
    if (capture.request.model !== manifest.gateway.model_id || capture.request.stream !== true) throw new Error('relay request has the wrong model or streaming mode')
  }
  const pluginTerminals = sidecar.filter(event => event.event_type === 'plugin_terminal')
  if (pluginTerminals.length !== 1) throw new Error(`expected one plugin terminal, found ${pluginTerminals.length}`)
  const pluginTerminal = pluginTerminals[0]?.payload
  if (pluginTerminal?.session_id !== dsh.header.id
    || pluginTerminal.cumulative_tokens !== cumulative
    || pluginTerminal.budget_overshoot_tokens !== Math.max(0, cumulative - manifest.budgets.total_model_tokens)
    || terminal.slot_delivered !== (pluginTerminal.delivered === true)
    || terminal.unexpected_retry !== (pluginTerminal.unexpected_retry === true)
    || terminal.budget_overshoot_tokens !== pluginTerminal.budget_overshoot_tokens) {
    throw new Error('plugin terminal, budget ledger, and Pier terminal disagree')
  }
  return usages
}

function buildExposure(
  decision: DecisionArtifact,
  sidecar: CanonicalEventEnvelope[],
  dsh: { header: DshHeader; events: DshEvent[] },
  relay: RelayCapture[],
): ExposureReceipt {
  const decisionEvents = sidecar.filter(event => event.event_type === 'decision')
  if (decisionEvents.length !== 1) throw new Error(`expected one sidecar decision, found ${decisionEvents.length}`)
  const sidecarDecision = decisionEvents[0]?.payload.decision
  if (canonicalHash(sidecarDecision) !== canonicalHash(decision)) throw new Error('sidecar decision differs from the host-frozen DecisionArtifact')
  const terminals = sidecar.filter(event => event.event_type === 'plugin_terminal')
  if (terminals.length !== 1) throw new Error(`expected one plugin terminal, found ${terminals.length}`)
  const observations = sidecar.filter(event => event.event_type === 'exposure_observed')
  if (observations.length === 0) {
    const terminal = terminals[0]
    if (terminal?.payload.delivered !== false || terminal.payload.reason !== 'slot_not_reached') {
      throw new Error('run has no exposure observation and no slot_not_reached terminal')
    }
    const receipt: ExposureReceipt = {
      schema_version: SCHEMA.exposure,
      run_id: decision.run_id,
      decision_id: decision.decision_id,
      arm: decision.arm,
      delivered: false,
      reason: 'slot_not_reached',
      delivery: decision.delivery,
      authority: decision.authority,
      slot: decision.slot,
      token_count: decision.token_count,
      content_sha256: decision.content_sha256,
    }
    assertExposureReceipt(receipt)
    return receipt
  }
  if (observations.length !== 1) throw new Error(`expected one exposure observation, found ${observations.length}`)
  const injections = sidecar.filter(event => event.event_type === 'exposure_injected')
  if (injections.length !== 1) throw new Error(`expected one exposure injection, found ${injections.length}`)
  const injected = injections[0]?.payload
  const observed = observations[0]?.payload as unknown as ExposureObservation
  if (observed.decision_id !== decision.decision_id || observed.content_sha256 !== decision.content_sha256
    || (observed as unknown as Record<string, unknown>).arm !== decision.arm
    || (observed as unknown as Record<string, unknown>).delivery !== decision.delivery
    || (observed as unknown as Record<string, unknown>).authority !== decision.authority
    || (observed as unknown as Record<string, unknown>).slot !== decision.slot
    || (observed as unknown as Record<string, unknown>).token_count !== decision.token_count
    || observed.session_id !== dsh.header.id) {
    throw new Error('exposure observation does not match the frozen decision')
  }
  if (injected?.decision_id !== decision.decision_id || injected.session_id !== dsh.header.id
    || injected.message_id !== observed.message_id || injected.content_sha256 !== decision.content_sha256
    || !Number.isInteger(injected.turn) || !Number.isInteger(injected.step)
    || !Number.isInteger(injected.batch_position) || Number(injected.batch_position) < 0) {
    throw new Error('exposure injection does not match its frozen decision and persisted observation')
  }
  const message = dshMessageAt(dsh.events, observed.dsh_seq)
  if (message.id !== observed.message_id) throw new Error('exposure message id does not match DSH persistence')
  if (sha256Text(message.content) !== decision.content_sha256) throw new Error('exposure content does not match DSH persistence')
  const persistedMatches = dsh.events.filter(event => event.type === 'user/message'
    && textFromContent(event.data.content) === decision.content
    && typeof event.data.source === 'object' && event.data.source !== null
    && (event.data.source as { kind?: unknown }).kind === 'plugin')
  if (persistedMatches.length !== 1) throw new Error('exposure does not identify one unique persisted DSH user/message')
  const postTool = firstPostToolStep(dsh.events)
  if (postTool === undefined || postTool.seq >= observed.dsh_seq
    || postTool.data.turn !== injected.turn || Number(postTool.data.step) + 1 !== injected.step) {
    throw new Error('exposure is not linked to the first completed tool step slot')
  }
  const matchingRequests = relay.filter(capture => requestContainsContent(capture.request, decision.content))
  if (matchingRequests.length === 0) throw new Error('exposure does not appear in any real model request')
  const capture = matchingRequests.reduce((first, current) => current.request_ordinal < first.request_ordinal ? current : first)
  const requestMessages = capture.request.messages
  if (!Array.isArray(requestMessages)) throw new Error('linked exposure request has no messages')
  const exactMessages = requestMessages.filter(message => typeof message === 'object' && message !== null
    && (message as { role?: unknown }).role === 'user'
    && textFromContent((message as { content?: unknown }).content) === decision.content)
  const tail = requestMessages.at(-1)
  if (exactMessages.length !== 1 || typeof tail !== 'object' || tail === null
    || (tail as { role?: unknown }).role !== 'user'
    || textFromContent((tail as { content?: unknown }).content) !== decision.content) {
    throw new Error('exposure is not the unique user message at the linked request batch tail')
  }
  const ref = requestRefs(sidecar).get(capture.request_ordinal)
  if (ref === undefined) throw new Error(`relay request ${capture.request_ordinal} has no request_started linkage`)
  if (ref.session_id !== observed.session_id || ref.turn !== injected.turn || ref.step !== injected.step) {
    throw new Error('exposure request coordinates do not match the injection and persisted message')
  }
  const receipt: ExposureReceipt = {
    schema_version: SCHEMA.exposure,
    run_id: decision.run_id,
    decision_id: decision.decision_id,
    arm: decision.arm,
    delivered: true,
    delivery: decision.delivery,
    authority: decision.authority,
    slot: decision.slot,
    token_count: decision.token_count,
    content_sha256: decision.content_sha256,
    session_id: observed.session_id,
    dsh_seq: observed.dsh_seq,
    message_id: observed.message_id,
    request_ref: ref,
  }
  assertExposureReceipt(receipt)
  return receipt
}

function verifierReward(verifier: Record<string, unknown>): number | null {
  for (const key of ['reward', 'score']) {
    const value = verifier[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  const rewards = verifier.rewards
  if (typeof rewards === 'object' && rewards !== null && !Array.isArray(rewards)) {
    for (const key of ['reward', 'score']) {
      const value = (rewards as Record<string, unknown>)[key]
      if (typeof value === 'number' && Number.isFinite(value)) return value
    }
    const values = Object.values(rewards).filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
    if (values.length === 1) return values[0] as number
  }
  return null
}

function totalUsage(sidecar: CanonicalEventEnvelope[]): number {
  let last = 0
  for (const event of sidecar) {
    if (event.event_type !== 'usage') continue
    const value = event.payload.cumulative_tokens
    if (!Number.isInteger(value) || Number(value) < last) throw new Error('sidecar has invalid cumulative token usage')
    last = Number(value)
  }
  return last
}

function firstPostToolStep(events: DshEvent[]): DshEvent | undefined {
  const toolSteps = new Set<string>()
  for (const event of events) {
    const turn = event.data.turn
    const step = event.data.step
    if (event.type === 'tool/result' && Number.isInteger(turn) && Number.isInteger(step)) toolSteps.add(`${turn}:${step}`)
    if (event.type === 'step/end' && toolSteps.has(`${String(turn)}:${String(step)}`)) return event
  }
  return undefined
}

function canonicalFileHash(events: CanonicalEventEnvelope[]): string {
  return sha256Text(events.map(canonicalJson).join('\n') + '\n')
}

export function replayRun(runDirectory: string, outputDirectory: string): ReplayResult {
  const runDir = resolve(runDirectory)
  const manifest = readJson<unknown>(join(runDir, RUN_FILES.manifest))
  assertManifest(manifest)
  if (canonicalHash(withoutVolatileFields(manifest as unknown as Record<string, unknown>)) !== manifest.manifest_hash) {
    throw new Error('manifest hash mismatch')
  }
  const decision = readJson<unknown>(join(runDir, RUN_FILES.decision))
  assertDecisionArtifact(decision)
  if (decision.manifest_hash !== manifest.manifest_hash) throw new Error('decision points to a different manifest')
  if (sha256Text(decision.content) !== decision.content_sha256) throw new Error('decision content hash mismatch')
  assertDecisionAgainstManifest(manifest, decision)
  const dsh = readDsh(join(runDir, RUN_FILES.dsh))
  const sidecar = readSidecar(join(runDir, RUN_FILES.sidecar), decision.run_id)
  const relay = readRelay(join(runDir, RUN_FILES.relay), decision.run_id)
  const pier = readJson<Record<string, unknown>>(join(runDir, RUN_FILES.pier))
  const verifier = readJson<Record<string, unknown>>(join(runDir, RUN_FILES.verifier))
  const terminal = readJson<TerminalArtifact>(join(runDir, RUN_FILES.terminal))
  const security = readJson<Record<string, unknown>>(join(runDir, RUN_FILES.security))
  if (terminal.schema_version !== SCHEMA.terminal || terminal.run_id !== decision.run_id) throw new Error('terminal artifact mismatch')
  if (security.schema_version !== 'memlifter.security-probe.v0.1'
    || security.uid !== 10001
    || security.upstream_key_in_agent_env !== false
    || security.upstream_key_file_readable !== false
    || security.root_relay_proc_environ_readable !== false
    || security.root_capture_log_readable !== false
    || security.solution_visible !== false
    || security.tests_visible_before_verifier !== false
    || security.app_writable !== true
    || security.decision_artifact_present_after_activation !== false
    || security.upstream_key_deleted_before_verifier !== true
    || security.run_id !== decision.run_id) {
    throw new Error('trusted-boundary security probe did not pass')
  }
  if (pier.trial_name !== decision.run_id) throw new Error('Pier trial metadata has a foreign run ID')
  if (verifier.schema_version !== 'memlifter.verifier-artifact.v0.1' || verifier.run_id !== decision.run_id) {
    throw new Error('verifier artifact has a foreign run ID or contract')
  }
  if (relay.some(capture => capture.usage === null)) throw new Error('one or more relay responses have no usage')

  const usageCount = assertLedger(manifest, dsh, sidecar, relay, terminal)
  const exposure = buildExposure(decision, sidecar, dsh, relay)
  const events: CanonicalEventEnvelope[] = []
  const push = (eventType: string, kind: CanonicalEventEnvelope['source']['kind'], uri: string, payload: Record<string, unknown>, sourceSeq?: number): void => {
    const source = {
      kind,
      uri,
      ...(sourceSeq === undefined ? {} : { source_seq: sourceSeq }),
      content_sha256: canonicalHash(normalize(payload)),
    }
    events.push(makeEnvelope(decision.run_id, events.length, eventType, source, normalize(payload) as Record<string, unknown>))
  }
  push('decision', 'memlifter', 'artifact://run/decision-artifact.json', decision as unknown as Record<string, unknown>)
  push('dsh/session', 'dsh', 'artifact://run/raw/dsh-session.jsonl', dsh.header)
  for (const event of dsh.events) push(`dsh/${event.type}`, 'dsh', 'artifact://run/raw/dsh-session.jsonl', event, event.seq)
  for (const event of sidecar) push(`sidecar/${event.event_type}`, 'memlifter', 'artifact://run/raw/memlifter-events.jsonl', event as unknown as Record<string, unknown>, event.seq)
  for (const capture of relay) push('relay/chat-completions', 'relay', 'artifact://run/raw/relay-capture.jsonl', capture as unknown as Record<string, unknown>, capture.request_ordinal - 1)
  push('pier/trial', 'pier', 'artifact://run/raw/pier-trial.json', pier)
  push('pier/security-probe', 'pier', 'artifact://run/raw/security-probe.json', security)
  const agentTerminalSeq = events.length
  push('agent/terminal', 'pier', 'artifact://run/raw/terminal.json', terminal as unknown as Record<string, unknown>)
  const verifierTerminalSeq = events.length
  push('verifier/terminal', 'verifier', 'artifact://run/raw/verifier.json', verifier)

  const postTool = firstPostToolStep(dsh.events)
  const postToolCanonical = postTool === undefined ? undefined : events.find(event => event.event_type === 'dsh/step/end' && event.source.source_seq === postTool.seq)
  const exposureCanonical = events.find(event => event.event_type === 'sidecar/exposure_observed')
  const checkpointRows: CheckpointRow[] = []
  const addCheckpoint = (checkpoint: CheckpointRow['checkpoint'], event: CanonicalEventEnvelope | undefined): void => {
    if (event === undefined) return
    checkpointRows.push({ checkpoint, canonical_seq: event.seq, event_hash: event.content_sha256, source_uri: event.source.uri })
  }
  addCheckpoint('post_tool_step', postToolCanonical)
  addCheckpoint('exposure', exposureCanonical)
  addCheckpoint('agent_terminal', events[agentTerminalSeq])
  addCheckpoint('verifier_terminal', events[verifierTerminalSeq])
  const checkpoints: CheckpointTable = {
    schema_version: 'memlifter.checkpoint-table.v0.1',
    run_id: decision.run_id,
    rows: checkpointRows,
  }
  const refs = [...requestRefs(sidecar).values()]
  const retryKeys = new Set(refs.filter(ref => ref.attempt > 1).map(ref => `${ref.turn}:${ref.step}`))
  const relayInternalRetry = relay.length > refs.length
  const failures: string[] = []
  if (!exposure.delivered) failures.push('slot_not_reached')
  if (terminal.termination === 'infrastructure_error') failures.push('agent_infrastructure_error')
  if (retryKeys.size > 0 || terminal.unexpected_retry || relayInternalRetry) failures.push('unexpected_retry')
  if (relay.length !== refs.length) failures.push('request_linkage_count_mismatch')
  if (usageCount !== relay.length) failures.push('usage_linkage_count_mismatch')
  if (verifier.completed !== true) failures.push('verifier_not_completed')
  if (checkpointRows.length !== 4) failures.push('checkpoint_missing')
  const outcome: OutcomeTable = {
    schema_version: 'memlifter.outcome-table.v0.1',
    run_id: decision.run_id,
    logical_unit_id: decision.logical_unit_id,
    task_id: decision.task_id,
    arm: decision.arm,
    agent_exit_code: terminal.agent_exit_code,
    termination: terminal.termination,
    commit_created: terminal.commit_created,
    git_head: terminal.git_head,
    git_status_porcelain: terminal.git_status_porcelain,
    verifier_reward: verifierReward(verifier),
    tokens: totalUsage(sidecar),
    calls: relay.length,
    wall_time_ms: terminal.wall_time_ms,
    budget_overshoot_tokens: terminal.budget_overshoot_tokens,
    unexpected_retry: terminal.unexpected_retry || retryKeys.size > 0 || relayInternalRetry,
    slot_delivered: exposure.delivered,
    infrastructure_valid: failures.length === 0,
    infrastructure_failures: failures,
  }

  mkdirSync(outputDirectory, { recursive: true })
  const canonicalEventsText = events.map(canonicalJson).join('\n') + '\n'
  const checkpointsText = `${canonicalJson(checkpoints)}\n`
  const outcomeText = `${canonicalJson(outcome)}\n`
  const exposureText = `${canonicalJson(exposure)}\n`
  writeFileSync(join(outputDirectory, 'canonical-events.jsonl'), canonicalEventsText, 'utf8')
  writeFileSync(join(outputDirectory, 'checkpoint-table.json'), checkpointsText, 'utf8')
  writeFileSync(join(outputDirectory, 'outcome-table.json'), outcomeText, 'utf8')
  writeFileSync(join(outputDirectory, 'exposure-receipt.json'), exposureText, 'utf8')
  return {
    run_id: decision.run_id,
    manifest,
    decision,
    exposure,
    canonical_events: events,
    checkpoints,
    outcome,
    hashes: {
      canonical_event_hash: sha256Text(canonicalEventsText),
      checkpoint_table_hash: sha256Text(checkpointsText),
      outcome_table_hash: sha256Text(outcomeText),
    },
  }
}
