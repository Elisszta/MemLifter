import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { Agent, EnvHttpProxyAgent, fetch as undiciFetch } from 'undici'
import { compileAllFixtures } from './fixtures.js'
import { assertManifest } from './contracts.js'
import { buildManifest, writeImmutableManifest } from './manifest.js'
import { findProjectRoot } from './project.js'
import { buildRuntimeBundle, type RuntimeBundleMetadata } from './runtime-bundle.js'
import type { ExperimentManifest } from './types.js'

interface SeedConfig {
  experiment_id: string
  source_repositories: Record<'dsh' | 'pier' | 'deep_swe', string>
  pins: ExperimentManifest['pins']
  tasks: Array<Omit<ExperimentManifest['tasks'][number], 'image_digest'>>
}

export interface PreflightCheck {
  name: string
  passed: boolean
  detail: string
}

export interface PreflightReport {
  schema_version: 'memlifter.preflight-report.v0.1'
  generated_at: string
  formal: boolean
  passed: boolean
  manifest_hash: string | null
  checks: PreflightCheck[]
}

export interface PreflightOptions {
  root?: string
  staticOnly?: boolean
  env?: NodeJS.ProcessEnv
}

function execute(command: string, args: string[], cwd: string): string {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
  if (result.status !== 0) {
    const safeError = (result.stderr || result.stdout || `${command} exited ${String(result.status)}`).trim()
    throw new Error(safeError.slice(0, 2000))
  }
  return result.stdout.trim()
}

function requiredEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim()
  if (!value) throw new Error(`missing required environment variable ${name}`)
  return value
}

function checkVersion(actual: string, expected: string, name: string): void {
  const normalized = actual.trim().replace(/^v/, '').replace(/^Python\s+/, '')
  if (normalized !== expected) throw new Error(`${name} must be ${expected}, found ${normalized}`)
}

function gitObjectExists(cache: string, sha: string, root: string): boolean {
  return spawnSync('git', ['--git-dir', cache, 'cat-file', '-e', `${sha}^{commit}`], { cwd: root }).status === 0
}

function verifyGitPin(cacheRoot: string, name: string, repository: string, sha: string, root: string): string {
  const cache = join(cacheRoot, `${name}.git`)
  if (!existsSync(cache)) {
    mkdirSync(cacheRoot, { recursive: true })
    execute('git', ['init', '--bare', cache], root)
  }
  if (!gitObjectExists(cache, sha, root)) execute('git', ['--git-dir', cache, 'fetch', '--depth=1', repository, sha], root)
  if (!gitObjectExists(cache, sha, root)) throw new Error(`${name} source pin ${sha} was not fetched as a commit`)
  return cache
}

function showGitFile(cache: string, sha: string, path: string, root: string): string {
  return execute('git', ['--git-dir', cache, 'show', `${sha}:${path}`], root)
}

function tomlString(toml: string, key: string): string {
  const match = toml.match(new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=\\s*"([^"]+)"`, 'm'))
  if (match?.[1] === undefined) throw new Error(`task.toml does not define ${key}`)
  return match[1]
}

function inspectDockerDigest(imageRef: string, root: string): string {
  let output = spawnSync('docker', ['image', 'inspect', '--format', '{{json .RepoDigests}}', imageRef], {
    cwd: root, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
  })
  if (output.status !== 0) {
    execute('docker', ['pull', imageRef], root)
    output = spawnSync('docker', ['image', 'inspect', '--format', '{{json .RepoDigests}}', imageRef], {
      cwd: root, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
    })
  }
  if (output.status !== 0) throw new Error(`cannot inspect pulled image ${imageRef}`)
  const repoDigests = JSON.parse(output.stdout.trim()) as unknown
  if (!Array.isArray(repoDigests)) throw new Error(`image ${imageRef} has no RepoDigests array`)
  const digest = repoDigests.map(String).map(value => value.match(/@(sha256:[a-f0-9]{64})$/)?.[1]).find(Boolean)
  if (digest === undefined) throw new Error(`image ${imageRef} has no immutable sha256 digest`)
  return digest
}

function chatUrl(baseUrl: string): URL {
  const base = new URL(baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`)
  if (base.pathname.endsWith('/v1/')) return new URL('chat/completions', base)
  return new URL('v1/chat/completions', base)
}

async function probeGateway(env: NodeJS.ProcessEnv): Promise<string> {
  const baseUrl = requiredEnv(env, 'MEMLIFTER_UPSTREAM_BASE_URL')
  const apiKey = requiredEnv(env, 'MEMLIFTER_UPSTREAM_API_KEY')
  const model = requiredEnv(env, 'MEMLIFTER_MODEL_ID')
  const maxOutput = Number(requiredEnv(env, 'MEMLIFTER_MODEL_MAX_OUTPUT_TOKENS'))
  const proxyConfigured = env.HTTPS_PROXY !== undefined || env.https_proxy !== undefined
    || env.HTTP_PROXY !== undefined || env.http_proxy !== undefined
  const httpsProxy = env.HTTPS_PROXY ?? env.https_proxy
  const httpProxy = env.HTTP_PROXY ?? env.http_proxy
  const noProxy = env.NO_PROXY ?? env.no_proxy
  const dispatcher = proxyConfigured
    ? new EnvHttpProxyAgent({
      connectTimeout: 30_000,
      ...(httpsProxy === undefined ? {} : { httpsProxy }),
      ...(httpProxy === undefined ? {} : { httpProxy }),
      ...(noProxy === undefined ? {} : { noProxy }),
    })
    : new Agent({ connectTimeout: 30_000 })
  let contentType: string
  let body: string
  try {
    const response = await undiciFetch(chatUrl(baseUrl), {
      dispatcher,
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'Call memlifter_preflight_probe exactly once with {"ok":true}. Do not answer with text.' }],
        tools: [{
          type: 'function',
          function: {
            name: 'memlifter_preflight_probe',
            description: 'Proves OpenAI-format streamed tool calls.',
            parameters: { type: 'object', additionalProperties: false, required: ['ok'], properties: { ok: { const: true } } },
          },
        }],
        tool_choice: { type: 'function', function: { name: 'memlifter_preflight_probe' } },
        stream: true,
        stream_options: { include_usage: true },
        temperature: 0,
        max_tokens: Math.min(128, maxOutput),
      }),
    })
    if (!response.ok) throw new Error(`gateway capability probe failed with HTTP ${response.status}`)
    contentType = response.headers.get('content-type') ?? ''
    if (!contentType.includes('text/event-stream')) throw new Error(`gateway did not return a streaming SSE response (${contentType || 'no content-type'})`)
    body = await response.text()
  } finally {
    await dispatcher.close()
  }
  const toolFragments = new Map<number, { name: string; arguments: string; type?: string }>()
  let usage = false
  let done = false
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue
    const data = line.slice(5).trim()
    if (data === '[DONE]') {
      done = true
      continue
    }
    if (!data) continue
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(data) as Record<string, unknown>
    } catch {
      throw new Error('gateway emitted malformed SSE JSON')
    }
    if (typeof parsed.usage === 'object' && parsed.usage !== null) {
      const observed = parsed.usage as { prompt_tokens?: unknown; completion_tokens?: unknown; total_tokens?: unknown }
      usage = [observed.prompt_tokens, observed.completion_tokens, observed.total_tokens]
        .every(value => Number.isSafeInteger(value) && Number(value) >= 0)
    }
    const choices = parsed.choices
    if (Array.isArray(choices)) {
      for (const choice of choices) {
        if (typeof choice !== 'object' || choice === null) continue
        const delta = (choice as { delta?: unknown }).delta
        if (typeof delta !== 'object' || delta === null || !Array.isArray((delta as { tool_calls?: unknown }).tool_calls)) continue
        for (const rawCall of (delta as { tool_calls: unknown[] }).tool_calls) {
          if (typeof rawCall !== 'object' || rawCall === null) continue
          const call = rawCall as { index?: unknown; type?: unknown; function?: unknown }
          if (!Number.isInteger(call.index) || Number(call.index) < 0) continue
          const current = toolFragments.get(Number(call.index)) ?? { name: '', arguments: '' }
          if (call.type !== undefined) current.type = String(call.type)
          if (typeof call.function === 'object' && call.function !== null) {
            const fn = call.function as { name?: unknown; arguments?: unknown }
            if (typeof fn.name === 'string') current.name += fn.name
            if (typeof fn.arguments === 'string') current.arguments += fn.arguments
          }
          toolFragments.set(Number(call.index), current)
        }
      }
    }
  }
  if (!done) throw new Error('gateway streaming response did not terminate with [DONE]')
  const toolCall = [...toolFragments.values()].some(call => {
    if (call.name !== 'memlifter_preflight_probe' || (call.type !== undefined && call.type !== 'function')) return false
    try {
      const args = JSON.parse(call.arguments) as { ok?: unknown }
      return args.ok === true
    } catch {
      return false
    }
  })
  if (!toolCall) throw new Error('gateway did not emit the requested OpenAI-format streamed tool call')
  if (!usage) throw new Error('gateway streaming response did not return usage')
  return new URL(baseUrl).hostname
}

function runtimePackageVersion(root: string): string {
  const path = resolve(root, 'packages/runtime/node_modules/@deepseek-ai/dsh/package.json')
  const pkg = JSON.parse(readFileSync(path, 'utf8')) as { version?: unknown }
  if (typeof pkg.version !== 'string') throw new Error('installed DSH package has no version')
  return pkg.version
}

function record(checks: PreflightCheck[], name: string, operation: () => string | void): void {
  try {
    const detail = operation()
    checks.push({ name, passed: true, detail: detail || 'ok' })
  } catch (error) {
    checks.push({ name, passed: false, detail: error instanceof Error ? error.message : String(error) })
  }
}

function describeNetworkError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const cause = typeof error === 'object' && error !== null
    ? (error as { cause?: unknown }).cause
    : undefined
  if (typeof cause !== 'object' || cause === null) return message
  const code = (cause as { code?: unknown }).code
  const causeMessage = (cause as { message?: unknown }).message
  const suffix = [typeof code === 'string' ? code : undefined, typeof causeMessage === 'string' ? causeMessage : undefined]
    .filter((value): value is string => value !== undefined && value !== message)
  return suffix.length === 0 ? message : `${message} (${suffix.join(': ')})`
}

export async function runPreflight(options: PreflightOptions = {}): Promise<PreflightReport> {
  const root = options.root ?? findProjectRoot()
  const env = options.env ?? process.env
  const staticOnly = options.staticOnly ?? false
  const config = JSON.parse(readFileSync(resolve(root, 'configs/phase-minus-1.json'), 'utf8')) as SeedConfig
  const checks: PreflightCheck[] = []
  record(checks, 'wsl2-ubuntu-24.04', () => {
    if (process.platform !== 'linux' || env.WSL_DISTRO_NAME !== 'Ubuntu-24.04') {
      throw new Error(`expected Ubuntu-24.04 WSL, found ${env.WSL_DISTRO_NAME ?? process.platform}`)
    }
    const osRelease = readFileSync('/etc/os-release', 'utf8')
    const kernel = readFileSync('/proc/sys/kernel/osrelease', 'utf8')
    if (!/^VERSION_ID="?24\.04"?$/m.test(osRelease) || !/microsoft-standard-WSL2/i.test(kernel)) {
      throw new Error('host is not Ubuntu 24.04 under WSL2')
    }
    return kernel.trim()
  })
  record(checks, 'node-version', () => checkVersion(process.version, config.pins.node, 'Node'))
  record(checks, 'pnpm-version', () => checkVersion(execute('pnpm', ['--version'], root), config.pins.pnpm, 'pnpm'))
  record(checks, 'python-version', () => checkVersion(execute(env.MEMLIFTER_PYTHON ?? 'python3', ['--version'], root), config.pins.python, 'Python'))
  record(checks, 'docker-engine', () => execute('docker', ['version', '--format', '{{.Server.Version}}'], root))
  record(checks, 'docker-compose', () => execute('docker', ['compose', 'version', '--short'], root))
  record(checks, 'dsh-package-pin', () => {
    const version = runtimePackageVersion(root)
    if (version !== config.pins.dsh.version) throw new Error(`installed DSH is ${version}, expected ${config.pins.dsh.version}`)
    return version
  })
  record(checks, 'pier-package-pin', () => {
    const version = execute(env.MEMLIFTER_PYTHON ?? 'python3', ['-c', 'import importlib.metadata; print(importlib.metadata.version("datacurve-pier"))'], root)
    if (version !== config.pins.pier.version) throw new Error(`installed Pier is ${version}, expected ${config.pins.pier.version}`)
    return version
  })
  record(checks, 'fixture-token-parity-and-leakage', () => {
    const fixtures = compileAllFixtures(root)
    if (fixtures.length !== 4 || fixtures.some(fixture => fixture.token_count !== 256)) throw new Error('fixture matrix or token count mismatch')
    return fixtures.map(fixture => `${fixture.task_id}/${fixture.arm}:${fixture.content_sha256}`).join(', ')
  })
  let runtimeBundle: RuntimeBundleMetadata | undefined
  record(checks, 'offline-runtime-bundle', () => {
    runtimeBundle = buildRuntimeBundle(root)
    return `${runtimeBundle.artifact_sha256} (${runtimeBundle.artifact_bytes} bytes)`
  })

  let deploymentReady = staticOnly
  if (!staticOnly) {
    try {
      for (const name of [
        'MEMLIFTER_UPSTREAM_BASE_URL', 'MEMLIFTER_UPSTREAM_API_KEY', 'MEMLIFTER_MODEL_ID',
        'MEMLIFTER_MODEL_CONTEXT_WINDOW', 'MEMLIFTER_MODEL_MAX_OUTPUT_TOKENS',
      ]) requiredEnv(env, name)
      const context = Number(requiredEnv(env, 'MEMLIFTER_MODEL_CONTEXT_WINDOW'))
      const output = Number(requiredEnv(env, 'MEMLIFTER_MODEL_MAX_OUTPUT_TOKENS'))
      if (!Number.isSafeInteger(context) || context <= 0 || !Number.isSafeInteger(output) || output <= 0 || output > context) {
        throw new Error('model context/output metadata must be positive integers and output must not exceed context')
      }
      const upstream = new URL(requiredEnv(env, 'MEMLIFTER_UPSTREAM_BASE_URL'))
      if (upstream.username || upstream.password || upstream.search || upstream.hash) {
        throw new Error('gateway base URL must not contain credentials, query parameters, or a fragment')
      }
      const loopback = ['127.0.0.1', 'localhost', '::1'].includes(upstream.hostname)
      if (upstream.protocol !== 'https:' && !(upstream.protocol === 'http:' && loopback)) {
        throw new Error('formal gateway input must use HTTPS; HTTP is allowed only for loopback contract tests')
      }
      deploymentReady = true
      checks.push({ name: 'gateway-deployment-inputs', passed: true, detail: 'all five required inputs are present and internally consistent' })
    } catch (error) {
      checks.push({ name: 'gateway-deployment-inputs', passed: false, detail: error instanceof Error ? error.message : String(error) })
    }
  }

  let deepSweCache: string | undefined
  if (!staticOnly && deploymentReady) {
    const cacheRoot = resolve(root, '.cache/source-pins')
    for (const key of ['dsh', 'pier', 'deep_swe'] as const) {
      record(checks, `${key}-source-pin`, () => {
        const cache = verifyGitPin(cacheRoot, key, config.source_repositories[key], config.pins[key].source_sha, root)
        if (key === 'deep_swe') deepSweCache = cache
        return config.pins[key].source_sha
      })
    }
  }

  if (!staticOnly && deploymentReady && deepSweCache !== undefined) {
    for (const task of config.tasks) {
      record(checks, `${task.task_id}-deep-swe-contract`, () => {
        const taskToml = showGitFile(deepSweCache as string, config.pins.deep_swe.source_sha, `tasks/${task.task_id}/task.toml`, root)
        if (tomlString(taskToml, 'base_commit_hash') !== task.base_commit) throw new Error('base commit differs from the pinned DeepSWE task')
        if (tomlString(taskToml, 'docker_image') !== task.image_ref) throw new Error('image reference differs from the pinned DeepSWE task')
        if (!taskToml.includes(`git diff --binary ${task.base_commit} HEAD`)) throw new Error('verifier patch collection is not base-to-Agent-HEAD')
        return `${task.base_commit} ${task.image_ref}`
      })
    }
  }

  let gatewayHostname: string | undefined
  if (!staticOnly && deploymentReady) {
    try {
      gatewayHostname = await probeGateway(env)
      checks.push({ name: 'gateway-stream-tool-usage', passed: true, detail: `streaming Chat Completions verified for ${gatewayHostname}` })
    } catch (error) {
      checks.push({ name: 'gateway-stream-tool-usage', passed: false, detail: describeNetworkError(error) })
    }
  }

  const imageDigests: Record<string, string> = {}
  if (!staticOnly && deploymentReady) {
    for (const task of config.tasks) {
      record(checks, `${task.task_id}-image-digest`, () => {
        const digest = inspectDockerDigest(task.image_ref, root)
        imageDigests[task.task_id] = digest
        return digest
      })
    }
  }

  let manifestHash: string | null = null
  if (!staticOnly && checks.every(check => check.passed) && gatewayHostname !== undefined && runtimeBundle !== undefined) {
    const manifest = buildManifest({ root, env, imageDigests, runtimeBundle })
    const manifestPath = resolve(root, 'runs/manifest.json')
    mkdirSync(resolve(root, 'runs'), { recursive: true })
    if (existsSync(manifestPath)) {
      const existing = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown
      assertManifest(existing)
      if (existing.manifest_hash !== manifest.manifest_hash) throw new Error('immutable manifest already exists with different deployment inputs or image digests')
      manifestHash = existing.manifest_hash
    } else {
      writeImmutableManifest(manifest, manifestPath)
      manifestHash = manifest.manifest_hash
    }
    checks.push({ name: 'immutable-manifest', passed: true, detail: manifestHash })
  }

  const report: PreflightReport = {
    schema_version: 'memlifter.preflight-report.v0.1',
    generated_at: new Date().toISOString(),
    formal: !staticOnly,
    passed: checks.every(check => check.passed) && (!staticOnly ? manifestHash !== null : true),
    manifest_hash: manifestHash,
    checks,
  }
  mkdirSync(resolve(root, 'runs'), { recursive: true })
  writeFileSync(resolve(root, staticOnly ? 'runs/preflight-static.json' : 'runs/preflight.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  return report
}
