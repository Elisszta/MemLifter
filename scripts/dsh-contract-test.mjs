import { createServer } from 'node:http'
import {
  closeSync,
  chmodSync,
  chownSync,
  cpSync,
  existsSync,
  lchownSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { buildRuntimeBundle, canonicalHash, sha256Text } from '../packages/core/dist/index.js'
import { startRelay } from '../packages/relay/dist/index.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
if (process.platform !== 'linux') throw new Error('DSH contract test must run in Ubuntu-24.04 WSL')
if (process.getuid?.() !== 0) throw new Error('DSH security contract test must run as WSL root')

const AGENT_UID = 10001

function chownTree(path, uid, gid) {
  const entry = lstatSync(path)
  if (entry.isSymbolicLink()) {
    lchownSync(path, uid, gid)
    return
  }
  chownSync(path, uid, gid)
  if (entry.isDirectory()) for (const name of readdirSync(path)) chownTree(join(path, name), uid, gid)
}

function lines(path) {
  const text = readFileSync(path, 'utf8')
  if (!text.endsWith('\n')) throw new Error(`${path} has a torn final line`)
  return text.trimEnd().split('\n').map(line => JSON.parse(line))
}

function textContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(block => block?.type === 'text' ? block.text : '').join('')
}

function requestContains(request, content) {
  return Array.isArray(request.messages) && request.messages.some(message => message?.role === 'user' && textContent(message.content) === content)
}

function toolNames(request) {
  if (!Array.isArray(request.tools)) return []
  return request.tools.map(tool => tool?.function?.name).filter(name => typeof name === 'string').sort()
}

function allFiles(directory) {
  return readdirSync(directory).flatMap(name => {
    const path = join(directory, name)
    return statSync(path).isDirectory() ? allFiles(path) : [path]
  })
}

async function mockGateway() {
  let requests = 0
  const bodies = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    if (request.headers.authorization !== 'Bearer mock-upstream-secret') {
      response.writeHead(401).end('unauthorized')
      return
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    bodies.push(body)
    requests += 1
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
    const base = { id: `chatcmpl-${requests}`, object: 'chat.completion.chunk', created: 0, model: 'mock-model' }
    if (requests === 1) {
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call-contract-1', type: 'function', function: { name: 'bash', arguments: '{"command":"printf contract-tool-ok","description":"Emit contract marker"}' } }] }, finish_reason: null }] })}\n\n`)
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`)
      response.write(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } })}\n\n`)
    } else if (requests === 2) {
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'CONTRACT_OK' }, finish_reason: null }] })}\n\n`)
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
      response.write(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 20, completion_tokens: 2, total_tokens: 22 } })}\n\n`)
    } else {
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: 'UNEXPECTED_REQUEST' }, finish_reason: 'stop' }] })}\n\n`)
      response.write(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`)
    }
    response.end('data: [DONE]\n\n')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('mock gateway did not bind')
  return {
    origin: `http://127.0.0.1:${address.port}/v1`,
    bodies,
    async close() { await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())) },
  }
}

async function runChild(command, args, options, timeoutMs = 120_000) {
  const child = spawn(command, args, options)
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', chunk => { stdout += chunk.toString() })
  child.stderr?.on('data', chunk => { stderr += chunk.toString() })
  const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs)
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', resolve)
  })
  clearTimeout(timer)
  return { code, stdout, stderr }
}

const temporary = mkdtempSync(join(tmpdir(), 'memlifter-dsh-contract-'))
let mock
let relay
let sidecarFd
try {
  const bundle = buildRuntimeBundle(root)
  const extraction = spawnSync('tar', ['-xzf', bundle.artifact_path, '-C', temporary], { encoding: 'utf8' })
  if (extraction.status !== 0) throw new Error(extraction.stderr || 'cannot extract runtime bundle')
  const runtime = join(temporary, 'runtime')
  const home = join(temporary, 'home')
  const workspace = join(temporary, 'workspace')
  const agentRun = join(temporary, 'agent')
  const sessionsRoot = join(temporary, 'sessions')
  mkdirSync(workspace)
  mkdirSync(agentRun)
  mkdirSync(sessionsRoot)
  const profile = join(home, 'profiles', 'memlifter-l0')
  mkdirSync(profile, { recursive: true })
  cpSync(join(temporary, 'profile'), profile, { recursive: true })
  mkdirSync(join(profile, 'node_modules', '@memlifter'), { recursive: true })
  symlinkSync(
    join(runtime, 'node_modules', '@memlifter', 'dsh-exposure'),
    join(profile, 'node_modules', '@memlifter', 'dsh-exposure'),
    'dir',
  )

  mock = await mockGateway()
  const capturePath = join(temporary, 'relay-capture.jsonl')
  const upstreamKeyPath = join(temporary, 'upstream.key')
  writeFileSync(upstreamKeyPath, 'mock-upstream-secret\n', { mode: 0o400 })
  relay = await startRelay({
    runId: 'dsh-contract-run',
    upstreamBaseUrl: mock.origin,
    upstreamApiKeyFile: upstreamKeyPath,
    inboundToken: 'mock-local-relay-token',
    capturePath,
  })
  const settings = readFileSync(join(root, 'dsh', 'settings.template.yaml'), 'utf8')
    .replaceAll('__MODEL_ID__', JSON.stringify('mock-model'))
    .replaceAll('__CONTEXT_WINDOW__', '65536')
    .replaceAll('__MAX_OUTPUT_TOKENS__', '1024')
    .replace('http://127.0.0.1:43127/v1', `${relay.origin}/v1`)
  writeFileSync(join(home, 'settings.yaml'), settings, { mode: 0o600 })

  const fixtureIndex = JSON.parse(readFileSync(join(root, 'fixtures', 'compiled', 'index.json'), 'utf8'))
  const fixture = fixtureIndex.fixtures.find(candidate => candidate.task_id === 'anko-default-function-arguments' && candidate.arm === 'treatment')
  if (!fixture) throw new Error('contract fixture missing')
  const decision = {
    schema_version: 'memlifter.decision-artifact.v0.1',
    decision_id: 'dsh-contract-decision',
    run_id: 'dsh-contract-run',
    logical_unit_id: 'anko-default-function-arguments--treatment',
    task_id: 'anko-default-function-arguments',
    arm: 'treatment',
    assignment_mode: 'fixed_fixture',
    slot: 'first_pre_step_after_completed_tool_step',
    delivery: 'message_batch_tail',
    authority: 'experiment_context/advisory',
    renderer: 'memlifter-advisory-card@0.1.0',
    tokenizer: 'cl100k_base',
    token_count: 256,
    content: fixture.content,
    content_sha256: fixture.content_sha256,
    manifest_hash: '0'.repeat(64),
  }
  const decisionPath = join(agentRun, 'decision-artifact.json')
  writeFileSync(decisionPath, `${JSON.stringify(decision)}\n`, { mode: 0o600 })
  const overlayPath = join(temporary, 'contract.patch.yml')
  writeFileSync(overlayPath, [
    '- id: session-persistence-jsonl',
    '  config:',
    `    root: ${JSON.stringify(sessionsRoot)}`,
    '    packChunks: false',
    '    compression: none',
    '    writeBatchMaxDelayMs: 1',
    '',
  ].join('\n'))
  const sidecarPath = join(temporary, 'memlifter-events.jsonl')
  sidecarFd = openSync(sidecarPath, 'ax', 0o600)
  chmodSync(temporary, 0o755)
  chownTree(home, AGENT_UID, AGENT_UID)
  chownTree(workspace, AGENT_UID, AGENT_UID)
  chownTree(agentRun, AGENT_UID, AGENT_UID)
  chownTree(sessionsRoot, AGENT_UID, AGENT_UID)
  const boundaryProbe = spawnSync('setpriv', [
    `--reuid=${AGENT_UID}`, `--regid=${AGENT_UID}`, '--clear-groups',
    'bash', '-lc', [
      `test "$(id -u)" = ${AGENT_UID}`,
      "! env | grep -q '^MEMLIFTER_UPSTREAM_API_KEY='",
      `test ! -r ${JSON.stringify(upstreamKeyPath)}`,
      `test ! -r /proc/${process.pid}/environ`,
      `test ! -r ${JSON.stringify(capturePath)}`,
    ].join('; '),
  ], { env: { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' }, encoding: 'utf8' })
  if (boundaryProbe.status !== 0) throw new Error(`UID boundary probe failed: ${boundaryProbe.stderr || boundaryProbe.stdout}`)
  const env = {
    HOME: home,
    PATH: `${join(runtime, 'bin')}:${join(runtime, 'node_modules', '.bin')}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
    DSH_HOME: home,
    DSH_CWD: workspace,
    MEMLIFTER_DECISION_ARTIFACT_PATH: decisionPath,
    MEMLIFTER_MODEL_ID: 'mock-model',
    MEMLIFTER_MODEL_MAX_OUTPUT_TOKENS: '1024',
    MEMLIFTER_RELAY_API_KEY: 'mock-local-relay-token',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
  }
  const configDump = spawnSync('setpriv', [
    `--reuid=${AGENT_UID}`, `--regid=${AGENT_UID}`, '--clear-groups',
    join(runtime, 'bin', 'node'),
    join(runtime, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    '--profile', 'memlifter-l0', '--dump-config',
  ], { cwd: workspace, env, encoding: 'utf8' })
  if (configDump.status !== 0) throw new Error(`DSH config dump failed: ${configDump.stderr || configDump.stdout}`)
  if (!existsSync(decisionPath)) throw new Error('config dump activated the exposure plugin and consumed the decision')
  if (configDump.stdout.includes('mock-upstream-secret') || configDump.stdout.includes('mock-local-relay-token')) {
    throw new Error('DSH config dump leaked a credential value')
  }
  writeFileSync(join(temporary, 'dsh-config.yaml'), configDump.stdout, { mode: 0o600 })
  const result = await runChild(
    'setpriv',
    [
      `--reuid=${AGENT_UID}`, `--regid=${AGENT_UID}`, '--clear-groups',
      join(runtime, 'bin', 'node'),
      join(runtime, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
      '--profile', 'memlifter-l0', '--patch', overlayPath,
      'Use bash once to inspect the workspace, then finish.',
    ],
    {
      cwd: workspace,
      env,
      stdio: ['ignore', 'pipe', 'pipe', sidecarFd],
    },
  )
  closeSync(sidecarFd)
  sidecarFd = undefined
  await relay.close()
  relay = undefined
  await mock.close()
  mock = undefined
  unlinkSync(upstreamKeyPath)
  writeFileSync(join(temporary, 'dsh.stdout.txt'), result.stdout)
  writeFileSync(join(temporary, 'dsh.stderr.txt'), result.stderr)
  if (result.code !== 0) throw new Error(`DSH contract child exited ${result.code}: ${result.stderr}`)
  if (!result.stdout.includes('CONTRACT_OK')) throw new Error('DSH did not complete the scripted two-request turn')
  if (existsSync(decisionPath)) throw new Error('plugin did not delete the plaintext DecisionArtifact')

  const captures = lines(capturePath)
  if (captures.length !== 2) throw new Error(`expected two real relay captures, got ${captures.length}`)
  if (requestContains(captures[0].request, decision.content)) throw new Error('exposure appeared in the first model request')
  if (!requestContains(captures[1].request, decision.content)) throw new Error('exposure is absent from the second model request')
  const secondMessages = captures[1].request.messages
  if (!Array.isArray(secondMessages) || textContent(secondMessages.at(-1)?.content) !== decision.content || secondMessages.at(-1)?.role !== 'user') {
    throw new Error('exposure is not the user message at the model-request batch tail')
  }
  for (const capture of captures) {
    const names = toolNames(capture.request)
    if (JSON.stringify(names) !== JSON.stringify(['bash', 'str_replace_editor'])) {
      throw new Error(`formal profile exposed unexpected tools: ${JSON.stringify(names)}`)
    }
  }
  if (captures[1].request_sha256 !== canonicalHash(captures[1].request)) throw new Error('captured HTTP request hash mismatch')

  const sidecar = lines(sidecarPath)
  const observed = sidecar.filter(event => event.event_type === 'exposure_observed')
  const terminal = sidecar.filter(event => event.event_type === 'plugin_terminal')
  if (observed.length !== 1 || terminal.length !== 1 || terminal[0].payload.delivered !== true) {
    throw new Error(`plugin did not persist one durable exposure and terminal: ${JSON.stringify({
      event_types: sidecar.map(event => event.event_type),
      observed: observed.length,
      terminal: terminal.map(event => event.payload),
    })}`)
  }
  if (sidecar.filter(event => event.event_type === 'request_started').length !== 2) throw new Error('request linkage count mismatch')
  if (sidecar.filter(event => event.event_type === 'usage').at(-1)?.payload.cumulative_tokens !== 35) throw new Error('disjoint token accounting mismatch')

  const sessionFiles = allFiles(sessionsRoot).filter(path => path.endsWith('.jsonl'))
  if (sessionFiles.length !== 1) throw new Error(`expected one DSH session JSONL, got ${sessionFiles.length}`)
  const session = lines(sessionFiles[0])
  const messages = session.filter(event => event.type === 'user/message' && sha256Text(textContent(event.data?.content)) === decision.content_sha256)
  if (messages.length !== 1) throw new Error('exposure does not map to one persisted DSH user/message')

  for (const path of allFiles(temporary)) {
    if (statSync(path).size > 16 * 1024 * 1024) continue
    const text = readFileSync(path, 'utf8')
    if (text.includes('mock-upstream-secret') || text.includes('mock-local-relay-token')) throw new Error(`credential leaked into ${path}`)
  }
  process.stdout.write(`PASS real DSH mock contract: 2 requests, exposure on request 2, ${fixture.token_count} tokens\n`)
} finally {
  if (sidecarFd !== undefined) closeSync(sidecarFd)
  await relay?.close()
  await mock?.close()
  rmSync(temporary, { recursive: true, force: true })
}
