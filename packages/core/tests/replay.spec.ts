import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import {
  SCHEMA,
  buildManifest,
  canonicalHash,
  canonicalJson,
  makeEnvelope,
  readCompiledFixtures,
  replayRun,
  sha256Text,
  verifyL0,
  type Arm,
  type DecisionArtifact,
  type RelayCapture,
  type TerminalArtifact,
} from '../src/index.js'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function jsonl(records: unknown[]): string {
  return records.map(canonicalJson).join('\n') + '\n'
}

function createSyntheticRun(
  taskId = 'anko-default-function-arguments',
  arm: Arm = 'control',
): { runDir: string; runId: string; manifestHash: string } {
  const root = process.cwd()
  const container = mkdtempSync(join(tmpdir(), 'memlifter-run-'))
  directories.push(container)
  const runDir = join(container, 'run')
  mkdirSync(join(runDir, 'raw'), { recursive: true })
  const digestA = `sha256:${'a'.repeat(64)}`
  const digestB = `sha256:${'b'.repeat(64)}`
  const manifest = buildManifest({
    root,
    now: new Date('2026-08-24T00:00:00.000Z'),
    env: {
      MEMLIFTER_UPSTREAM_BASE_URL: 'https://gateway.example/v1',
      MEMLIFTER_MODEL_ID: 'model-under-test',
      MEMLIFTER_MODEL_CONTEXT_WINDOW: '65536',
      MEMLIFTER_MODEL_MAX_OUTPUT_TOKENS: '8192',
    },
    imageDigests: {
      'anko-default-function-arguments': digestA,
      'happy-dom-abort-pending-body-reads': digestB,
    },
    runtimeBundle: {
      schema_version: 'memlifter.runtime-bundle.v0.1',
      artifact_path: '/not-used/runtime.tar.gz',
      artifact_sha256: 'c'.repeat(64),
      artifact_bytes: 1234,
      input_hash: 'd'.repeat(64),
      node_version: '22.21.1',
      pnpm_version: '11.7.0',
      dsh_version: '0.1.1-rc.2',
    },
  })
  writeFileSync(join(runDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  const fixture = readCompiledFixtures(root).find(candidate => candidate.task_id === taskId && candidate.arm === arm)
  if (fixture === undefined) throw new Error('compiled fixture missing')
  const runId = `${taskId}--${arm}--a1-test`
  const decision: DecisionArtifact = {
    schema_version: SCHEMA.decision,
    decision_id: `decision-${taskId}-${arm}-a1`,
    run_id: runId,
    logical_unit_id: `${taskId}--${arm}`,
    task_id: taskId,
    arm,
    assignment_mode: 'fixed_fixture',
    slot: 'first_pre_step_after_completed_tool_step',
    delivery: 'message_batch_tail',
    authority: 'experiment_context/advisory',
    renderer: 'memlifter-advisory-card@0.1.0',
    tokenizer: 'cl100k_base',
    token_count: 256,
    content: fixture.content,
    content_sha256: fixture.content_sha256,
    manifest_hash: manifest.manifest_hash,
  }
  writeFileSync(join(runDir, 'decision-artifact.json'), `${JSON.stringify(decision, null, 2)}\n`)
  const dshEvents = [
    { seq: 0, type: 'step/start', data: { turn: 1, step: 0 } },
    { seq: 1, type: 'tool/result', data: { turn: 1, step: 0, message: { id: 'tool-result-1', role: 'tool', content: [{ type: 'text', text: 'ok' }] } } },
    { seq: 2, type: 'step/end', data: { turn: 1, step: 0, reason: { kind: 'tool' } } },
    { seq: 3, type: 'user/message', data: { id: 'exposure-message-1', role: 'user', content: [{ type: 'text', text: decision.content }], source: { kind: 'plugin', plugin: 'memlifter-exposure' } } },
    { seq: 4, type: 'request/header', data: { turn: 1, step: 1, header: { provider: 'memlifter-gateway', model: 'model-under-test', maxTokens: 8192, temperature: 0 } } },
    { seq: 5, type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'assistant-2', role: 'assistant', content: [{ type: 'text', text: 'done' }] }, usage: { inputTokens: 200, outputTokens: 20, cacheReadTokens: 10, cacheWriteTokens: 0 } } },
    { seq: 6, type: 'step/end', data: { turn: 1, step: 1, reason: { kind: 'completed' } } },
    { seq: 7, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  writeFileSync(join(runDir, 'raw/dsh-session.jsonl'), jsonl([
    { type: 'session', version: 0, id: 'session-1', cwd: '/app', createdAt: 'ignored' },
    ...dshEvents,
  ]))
  const sidecarPayloads: Array<[string, Record<string, unknown>]> = [
    ['decision', { decision }],
    ['exposure_injected', { decision_id: decision.decision_id, session_id: 'session-1', turn: 1, step: 1, message_id: 'exposure-message-1', batch_position: 0, content_sha256: decision.content_sha256 }],
    ['exposure_observed', { decision_id: decision.decision_id, arm: decision.arm, delivered: true, delivery: decision.delivery, authority: decision.authority, slot: decision.slot, token_count: 256, content_sha256: decision.content_sha256, session_id: 'session-1', dsh_seq: 3, message_id: 'exposure-message-1' }],
    ['request_started', { request_ordinal: 1, request_ref: { session_id: 'session-1', turn: 1, step: 1, attempt: 1 } }],
    ['usage', { session_id: 'session-1', dsh_seq: 5, usage: { inputTokens: 200, outputTokens: 20, cacheReadTokens: 10, cacheWriteTokens: 0 }, usage_tokens: 230, cumulative_tokens: 230 }],
    ['plugin_terminal', { schema_version: SCHEMA.terminal, session_id: 'session-1', delivered: true, cumulative_tokens: 230, budget_overshoot_tokens: 0, unexpected_retry: false }],
  ]
  const sidecar = sidecarPayloads.map(([type, payload], seq) => makeEnvelope(runId, seq, type, { kind: 'memlifter', uri: 'artifact://run/memlifter-events.jsonl', source_seq: seq }, payload))
  writeFileSync(join(runDir, 'raw/memlifter-events.jsonl'), jsonl(sidecar))
  const request = {
    model: 'model-under-test',
    messages: [
      { role: 'system', content: 'You are a coding agent.' },
      { role: 'user', content: decision.content },
    ],
    tools: [
      { type: 'function', function: { name: 'bash', parameters: { type: 'object' } } },
      { type: 'function', function: { name: 'str_replace_editor', parameters: { type: 'object' } } },
    ],
    stream: true,
    stream_options: { include_usage: true },
    temperature: 0,
    max_tokens: 8192,
  }
  const capture: RelayCapture = {
    schema_version: SCHEMA.relayCapture,
    run_id: runId,
    request_ordinal: 1,
    received_at: '2026-08-24T00:01:00.000Z',
    method: 'POST',
    path: '/v1/chat/completions',
    upstream_hostname: 'gateway.example',
    request,
    request_sha256: canonicalHash(request),
    inbound_authorization_present: true,
    upstream_authorization_redacted: true,
    response_status: 200,
    usage: { prompt_tokens: 210, completion_tokens: 20, total_tokens: 230 },
  }
  writeFileSync(join(runDir, 'raw/relay-capture.jsonl'), jsonl([capture]))
  writeFileSync(join(runDir, 'raw/pier-trial.json'), `${JSON.stringify({ trial_name: runId, task_id: decision.task_id, agent: 'DshAgent' })}\n`)
  writeFileSync(join(runDir, 'raw/security-probe.json'), `${JSON.stringify({
    schema_version: 'memlifter.security-probe.v0.1', uid: 10001,
    upstream_key_in_agent_env: false, upstream_key_file_readable: false,
    root_relay_proc_environ_readable: false, root_capture_log_readable: false,
    solution_visible: false, tests_visible_before_verifier: false, app_writable: true,
    decision_artifact_present_after_activation: false, run_id: runId,
    upstream_key_deleted_before_verifier: true,
  })}\n`)
  writeFileSync(join(runDir, 'raw/verifier.json'), `${JSON.stringify({
    schema_version: 'memlifter.verifier-artifact.v0.1', run_id: runId, completed: true,
    reward: 0, patch_sha256: sha256Text(''),
  })}\n`)
  const terminal: TerminalArtifact = {
    schema_version: SCHEMA.terminal,
    run_id: runId,
    agent_exit_code: 0,
    termination: 'completed',
    wall_time_ms: 1234,
    git_head: manifest.tasks.find(task => task.task_id === taskId)?.base_commit ?? null,
    git_status_porcelain: '',
    commit_created: false,
    slot_delivered: true,
    unexpected_retry: false,
    budget_overshoot_tokens: 0,
  }
  writeFileSync(join(runDir, 'raw/terminal.json'), `${JSON.stringify(terminal)}\n`)
  return { runDir, runId, manifestHash: manifest.manifest_hash }
}

describe('replay', () => {
  it('reconstructs one linked run byte-identically in independent directories', () => {
    const { runDir, runId } = createSyntheticRun()
    const left = mkdtempSync(join(tmpdir(), 'memlifter-replay-left-'))
    const right = mkdtempSync(join(tmpdir(), 'memlifter-replay-right-'))
    directories.push(left, right)
    const first = replayRun(runDir, left)
    const second = replayRun(runDir, right)
    expect(first.run_id).toBe(runId)
    expect(first.exposure.delivered).toBe(true)
    expect(first.outcome.infrastructure_valid).toBe(true)
    expect(first.hashes).toEqual(second.hashes)
    for (const filename of ['canonical-events.jsonl', 'checkpoint-table.json', 'outcome-table.json', 'exposure-receipt.json']) {
      expect(readFileSync(join(left, filename))).toEqual(readFileSync(join(right, filename)))
    }
  })

  it('refuses a torn sidecar tail', () => {
    const { runDir } = createSyntheticRun()
    const sidecar = join(runDir, 'raw/memlifter-events.jsonl')
    writeFileSync(sidecar, `${readFileSync(sidecar, 'utf8')}{"partial":`)
    const output = mkdtempSync(join(tmpdir(), 'memlifter-replay-torn-'))
    directories.push(output)
    expect(() => replayRun(runDir, output)).toThrow(/torn final line/)
  })

  it('uses an explicit nested verifier reward instead of averaging verifier metrics', () => {
    const { runDir, runId } = createSyntheticRun()
    writeFileSync(join(runDir, 'raw/verifier.json'), `${JSON.stringify({
      schema_version: 'memlifter.verifier-artifact.v0.1', run_id: runId, completed: true,
      rewards: {
        reward: 0,
        f2p_total: 2,
        f2p_passed: 0,
        p2p_total: 119,
        p2p_passed: 119,
        partial: 0.9834710743801653,
      },
    })}\n`)
    const output = mkdtempSync(join(tmpdir(), 'memlifter-replay-verifier-reward-'))
    directories.push(output)
    const replay = replayRun(runDir, output)
    expect(replay.outcome.verifier_reward).toBe(0)
  })

  it('passes the four-unit L0 gate without computing an effect delta', () => {
    const project = mkdtempSync(join(tmpdir(), 'memlifter-l0-project-'))
    directories.push(project)
    const runsRoot = join(project, 'runs')
    mkdirSync(runsRoot)
    cpSync(join(process.cwd(), 'fixtures'), join(project, 'fixtures'), { recursive: true })
    const units: Array<[string, Arm]> = [
      ['anko-default-function-arguments', 'control'],
      ['anko-default-function-arguments', 'treatment'],
      ['happy-dom-abort-pending-body-reads', 'control'],
      ['happy-dom-abort-pending-body-reads', 'treatment'],
    ]
    let manifestHash: string | undefined
    const logicalUnits = units.map(([taskId, arm]) => {
      const run = createSyntheticRun(taskId, arm)
      manifestHash ??= run.manifestHash
      expect(run.manifestHash).toBe(manifestHash)
      cpSync(run.runDir, join(runsRoot, run.runId), { recursive: true })
      return {
        logical_unit_id: `${taskId}--${arm}`,
        attempts: [{ run_id: run.runId, attempt: 1, directory: run.runId }],
      }
    })
    writeFileSync(join(runsRoot, 'l0-index.json'), `${JSON.stringify({
      schema_version: 'memlifter.l0-run-index.v0.1', manifest_hash: manifestHash, logical_units: logicalUnits,
    }, null, 2)}\n`)
    const report = verifyL0(runsRoot)
    expect(report.passed).toBe(true)
    expect(report.units).toHaveLength(4)
    expect(report.statement).toContain('no memory-effect or causal claim')
    expect(JSON.stringify(report)).not.toContain('treatment_control_delta')
  })
})
