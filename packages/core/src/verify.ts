import { closeSync, existsSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { countCl100kTokens } from './fixtures.js'
import { replayRun, type ReplayResult } from './replay.js'

export interface RunAttemptRecord {
  run_id: string
  attempt: number
  directory: string
  supersedes_run_id?: string
}

export interface RunIndexUnit {
  logical_unit_id: string
  attempts: RunAttemptRecord[]
}

export interface L0RunIndex {
  schema_version: 'memlifter.l0-run-index.v0.1'
  manifest_hash: string
  logical_units: RunIndexUnit[]
}

export interface L0UnitReport {
  logical_unit_id: string
  selected_run_id: string | null
  selected_attempt: number | null
  valid: boolean
  terminal: string | null
  verifier_reward: number | null
  tokens: number | null
  calls: number | null
  wall_time_ms: number | null
  replay_hashes: ReplayResult['hashes'] | null
  errors: string[]
}

export interface L0Report {
  schema_version: 'memlifter.l0-report.v0.1'
  manifest_hash: string
  passed: boolean
  units: L0UnitReport[]
  cross_arm_errors: string[]
  statement: 'This report validates infrastructure only and makes no memory-effect or causal claim.'
}

const expectedLogicalUnits = [
  'anko-default-function-arguments--control',
  'anko-default-function-arguments--treatment',
  'happy-dom-abort-pending-body-reads--control',
  'happy-dom-abort-pending-body-reads--treatment',
] as const

function readIndex(path: string): L0RunIndex {
  const index = JSON.parse(readFileSync(path, 'utf8')) as L0RunIndex
  if (index.schema_version !== 'memlifter.l0-run-index.v0.1' || !Array.isArray(index.logical_units)) {
    throw new Error('l0-index.json has an unsupported shape')
  }
  const ids = index.logical_units.map(unit => unit.logical_unit_id)
  if (JSON.stringify(ids) !== JSON.stringify(expectedLogicalUnits)) {
    throw new Error('l0-index.json does not contain exactly the frozen logical-unit order')
  }
  if (!/^[a-f0-9]{64}$/.test(index.manifest_hash)) throw new Error('l0-index.json has an invalid manifest hash')
  return index
}

function selectedAttempt(unit: RunIndexUnit): RunAttemptRecord {
  if (unit.attempts.length === 0) throw new Error(`${unit.logical_unit_id} has no recorded attempt`)
  const ordered = [...unit.attempts].sort((left, right) => left.attempt - right.attempt)
  const runIds = new Set<string>()
  for (let index = 0; index < ordered.length; index += 1) {
    const attempt = ordered[index] as RunAttemptRecord
    if (attempt.attempt !== index + 1) throw new Error(`${unit.logical_unit_id} attempt sequence is not contiguous`)
    if (runIds.has(attempt.run_id)) throw new Error(`${unit.logical_unit_id} reuses a run ID across attempts`)
    runIds.add(attempt.run_id)
    if (index > 0 && attempt.supersedes_run_id !== ordered[index - 1]?.run_id) {
      throw new Error(`${unit.logical_unit_id} attempt ${attempt.attempt} does not explicitly supersede the prior run`)
    }
  }
  return ordered.at(-1) as RunAttemptRecord
}

function compareReplayBytes(leftDir: string, rightDir: string): void {
  for (const filename of ['canonical-events.jsonl', 'checkpoint-table.json', 'outcome-table.json', 'exposure-receipt.json']) {
    const left = readFileSync(join(leftDir, filename))
    const right = readFileSync(join(rightDir, filename))
    if (!left.equals(right)) throw new Error(`independent replay mismatch for ${filename}`)
  }
}

function assertRequestDialect(result: ReplayResult): void {
  const captures = result.canonical_events.filter(event => event.event_type === 'relay/chat-completions')
  for (const capture of captures) {
    const request = (capture.payload as { request?: unknown }).request
    if (typeof request !== 'object' || request === null || Array.isArray(request)) throw new Error('relay event has no request body')
    const body = request as Record<string, unknown>
    if (body.temperature !== 0 || !Number.isInteger(body.max_tokens) || body.stream !== true
      || typeof body.stream_options !== 'object' || body.stream_options === null
      || (body.stream_options as { include_usage?: unknown }).include_usage !== true) {
      throw new Error('captured request violates temperature/max_tokens/streamed-usage dialect')
    }
    for (const field of ['reasoning', 'reasoning_effort', 'thinking', 'top_p', 'stop', 'max_completion_tokens']) {
      if (Object.hasOwn(body, field)) throw new Error(`captured request contains forbidden field ${field}`)
    }
    if (!Array.isArray(body.messages)) throw new Error('captured request has no messages array')
    if (body.messages.some(message => typeof message === 'object' && message !== null && (message as { role?: unknown }).role === 'developer')) {
      throw new Error('captured request contains a developer message')
    }
    if (!Array.isArray(body.tools)) throw new Error('captured request has no tools array')
    const toolNames = body.tools.map(tool => {
      if (typeof tool !== 'object' || tool === null) return undefined
      const fn = (tool as { function?: unknown }).function
      return typeof fn === 'object' && fn !== null ? (fn as { name?: unknown }).name : undefined
    }).filter((name): name is string => typeof name === 'string').sort()
    if (JSON.stringify(toolNames) !== JSON.stringify(['bash', 'str_replace_editor'])) {
      throw new Error(`captured request has the wrong formal tool set: ${toolNames.join(', ')}`)
    }
  }
}

function assertNoSecretLeak(runDir: string): void {
  const secret = process.env.MEMLIFTER_UPSTREAM_API_KEY?.trim()
  const visit = (directory: string): string[] => readdirSync(directory).flatMap(name => {
    const path = join(directory, name)
    const entry = lstatSync(path)
    if (entry.isSymbolicLink()) throw new Error(`${path.slice(runDir.length + 1)} is a forbidden run-artifact symlink`)
    return entry.isDirectory() ? visit(path) : [path]
  })
  for (const path of visit(runDir)) {
    const fd = openSync(path, 'r')
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    const carryLength = Math.max(1024, secret?.length ?? 0)
    let carry = ''
    try {
      for (;;) {
        const bytes = readSync(fd, buffer, 0, buffer.length, null)
        if (bytes === 0) break
        const text = carry + buffer.toString('utf8', 0, bytes)
        const relative = path.slice(runDir.length + 1)
        if (secret && text.includes(secret)) throw new Error(`${relative} contains the upstream API key`)
        if (/Bearer\s+[A-Za-z0-9._~+/-]{8,}/i.test(text)) throw new Error(`${relative} contains a bearer credential`)
        if (/"authorization"\s*:\s*"(?!\[REDACTED\])/i.test(text)) throw new Error(`${relative} contains an unredacted Authorization value`)
        carry = text.slice(-carryLength)
      }
    } finally {
      closeSync(fd)
    }
  }
}

function assertNoCounterfactualLeak(result: ReplayResult, runDir: string): void {
  const otherArm = result.decision.arm === 'control' ? 'treatment' : 'control'
  const projectRoot = dirname(dirname(runDir))
  const fixturePath = join(projectRoot, 'fixtures', 'compiled', `${result.decision.task_id}.${otherArm}.txt`)
  if (!existsSync(fixturePath)) throw new Error(`counterfactual fixture is missing for ${result.decision.task_id}/${otherArm}`)
  const counterfactual = readFileSync(fixturePath, 'utf8')
  for (const relative of ['raw/dsh-session.jsonl', 'raw/relay-capture.jsonl', 'raw/dsh.stdout.txt', 'raw/dsh.stderr.txt']) {
    const path = join(runDir, relative)
    if (existsSync(path) && readFileSync(path, 'utf8').includes(counterfactual)) {
      throw new Error(`${relative} contains the unassigned arm fixture`)
    }
  }
  const requestText = JSON.stringify(result.canonical_events
    .filter(event => event.event_type === 'relay/chat-completions')
    .map(event => (event.payload as { request?: unknown }).request))
  for (const forbidden of [result.decision.decision_id, result.decision.run_id, 'assignment_mode', 'propensity']) {
    if (requestText.includes(forbidden)) throw new Error(`model request leaked decision metadata: ${forbidden}`)
  }
  if (/"(?:arm|score|propensity|assignment_mode|random_seed)"\s*:/.test(requestText)) {
    throw new Error('model request leaked a decision-only metadata field')
  }
}

function assertRun(result: ReplayResult, expectedLogicalUnit: string, manifestHash: string, runDir: string): void {
  if (result.decision.logical_unit_id !== expectedLogicalUnit) throw new Error('selected run belongs to another logical unit')
  if (result.manifest.manifest_hash !== manifestHash) throw new Error('selected run belongs to another manifest')
  if (countCl100kTokens(result.decision.content) !== 256) throw new Error('decision content is not exactly 256 cl100k_base tokens')
  if (!result.exposure.delivered) throw new Error('slot was not reached')
  if (!result.outcome.infrastructure_valid) throw new Error(result.outcome.infrastructure_failures.join(', '))
  if (result.outcome.termination === 'infrastructure_error') throw new Error('run terminated with an infrastructure error')
  assertRequestDialect(result)
  assertNoSecretLeak(runDir)
  assertNoCounterfactualLeak(result, runDir)
}

function crossArmChecks(results: Map<string, ReplayResult>): string[] {
  const errors: string[] = []
  for (const taskId of ['anko-default-function-arguments', 'happy-dom-abort-pending-body-reads']) {
    const control = results.get(`${taskId}--control`)
    const treatment = results.get(`${taskId}--treatment`)
    if (control === undefined || treatment === undefined) continue
    for (const field of ['delivery', 'authority', 'slot', 'token_count'] as const) {
      if (control.exposure[field] !== treatment.exposure[field]) errors.push(`${taskId}: exposure ${field} differs across arms`)
    }
    if (control.decision.renderer !== treatment.decision.renderer) errors.push(`${taskId}: renderer differs across arms`)
    if (control.decision.tokenizer !== treatment.decision.tokenizer) errors.push(`${taskId}: tokenizer differs across arms`)
  }
  return errors
}

function markdownReport(report: L0Report): string {
  const lines = [
    '# MemLifter Phase -1 / L0 report',
    '',
    `Infrastructure gate: **${report.passed ? 'PASS' : 'FAIL'}**`,
    '',
    '| Logical unit | Run | Attempt | Chain valid | Terminal | Reward | Tokens | Calls | Wall time |',
    '| --- | --- | ---: | --- | --- | ---: | ---: | ---: | ---: |',
  ]
  for (const unit of report.units) {
    lines.push(`| ${unit.logical_unit_id} | ${unit.selected_run_id ?? '-'} | ${unit.selected_attempt ?? '-'} | ${unit.valid ? 'yes' : 'no'} | ${unit.terminal ?? '-'} | ${unit.verifier_reward ?? '-'} | ${unit.tokens ?? '-'} | ${unit.calls ?? '-'} | ${unit.wall_time_ms ?? '-'} ms |`)
    for (const error of unit.errors) lines.push(`\n- ${unit.logical_unit_id}: ${error}`)
  }
  for (const error of report.cross_arm_errors) lines.push(`\n- cross-arm: ${error}`)
  lines.push('', report.statement, '')
  return lines.join('\n')
}

export function verifyL0(runsRoot: string): L0Report {
  const root = resolve(runsRoot)
  const index = readIndex(join(root, 'l0-index.json'))
  const unitsById = new Map(index.logical_units.map(unit => [unit.logical_unit_id, unit]))
  const reports: L0UnitReport[] = []
  const successful = new Map<string, ReplayResult>()
  for (const logicalUnitId of expectedLogicalUnits) {
    const unitReport: L0UnitReport = {
      logical_unit_id: logicalUnitId,
      selected_run_id: null,
      selected_attempt: null,
      valid: false,
      terminal: null,
      verifier_reward: null,
      tokens: null,
      calls: null,
      wall_time_ms: null,
      replay_hashes: null,
      errors: [],
    }
    reports.push(unitReport)
    try {
      const unit = unitsById.get(logicalUnitId)
      if (unit === undefined) throw new Error('logical unit is missing from l0-index.json')
      const selected = selectedAttempt(unit)
      unitReport.selected_run_id = selected.run_id
      unitReport.selected_attempt = selected.attempt
      const runDir = resolve(root, selected.directory)
      if (dirname(runDir) !== root || selected.directory !== selected.run_id) {
        throw new Error('run directory must be an immediate child named by its run ID')
      }
      const firstDir = mkdtempSync(join(tmpdir(), 'memlifter-replay-a-'))
      const secondDir = mkdtempSync(join(tmpdir(), 'memlifter-replay-b-'))
      try {
        const first = replayRun(runDir, firstDir)
        const second = replayRun(runDir, secondDir)
        if (first.run_id !== selected.run_id || second.run_id !== selected.run_id) throw new Error('selected run ID differs from replay facts')
        compareReplayBytes(firstDir, secondDir)
        if (JSON.stringify(first.hashes) !== JSON.stringify(second.hashes)) throw new Error('independent replay hashes differ')
        assertRun(first, logicalUnitId, index.manifest_hash, runDir)
        unitReport.terminal = first.outcome.termination
        unitReport.verifier_reward = first.outcome.verifier_reward
        unitReport.tokens = first.outcome.tokens
        unitReport.calls = first.outcome.calls
        unitReport.wall_time_ms = first.outcome.wall_time_ms
        unitReport.replay_hashes = first.hashes
        unitReport.valid = true
        successful.set(logicalUnitId, first)
      } finally {
        rmSync(firstDir, { recursive: true, force: true })
        rmSync(secondDir, { recursive: true, force: true })
      }
    } catch (error) {
      unitReport.errors.push(error instanceof Error ? error.message : String(error))
    }
  }
  const crossArmErrors = crossArmChecks(successful)
  const report: L0Report = {
    schema_version: 'memlifter.l0-report.v0.1',
    manifest_hash: index.manifest_hash,
    passed: reports.every(unit => unit.valid) && crossArmErrors.length === 0,
    units: reports,
    cross_arm_errors: crossArmErrors,
    statement: 'This report validates infrastructure only and makes no memory-effect or causal claim.',
  }
  writeFileSync(join(root, 'l0-report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  writeFileSync(join(root, 'l0-report.md'), markdownReport(report), 'utf8')
  return report
}
