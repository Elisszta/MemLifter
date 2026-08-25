import { chmodSync, openSync, closeSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { canonicalHash, sha256Text, withoutVolatileFields } from './canonical.js'
import { assertManifest } from './contracts.js'
import { compileAllFixtures } from './fixtures.js'
import { findProjectRoot } from './project.js'
import { SCHEMA, type ExperimentManifest } from './types.js'
import type { RuntimeBundleMetadata } from './runtime-bundle.js'

interface SeedConfig {
  experiment_id: string
  pins: ExperimentManifest['pins']
  tasks: Array<Omit<ExperimentManifest['tasks'][number], 'image_digest'>>
  logical_units: ExperimentManifest['logical_units']
}

const disabledCapabilities = [
  'web', 'subagent', 'skills', 'compaction', 'plan', 'todo', 'jobs', 'interactive_approval',
]

function pierAdapterHash(root: string): string {
  const files = [
    resolve(root, 'pyproject.toml'),
    resolve(root, 'uv.lock'),
    resolve(root, 'dsh/settings.template.yaml'),
    resolve(root, 'scripts/memlifter.ps1'),
    resolve(root, 'scripts/memlifter-wsl.sh'),
  ]
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory() && entry.name !== '__pycache__') visit(path)
      else if (entry.isFile() && entry.name.endsWith('.py')) files.push(path)
    }
  }
  visit(resolve(root, 'python/memlifter_pier'))
  return canonicalHash(files.sort().map(path => ({
    path: relative(root, path).replaceAll('\\', '/'),
    content_sha256: sha256Text(readFileSync(path)),
  })))
}

function upstreamHostname(baseUrl: string): string {
  const parsed = new URL(baseUrl)
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('MEMLIFTER_UPSTREAM_BASE_URL must not contain credentials, query parameters, or a fragment')
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname))) {
    throw new Error('MEMLIFTER_UPSTREAM_BASE_URL must use HTTPS; HTTP is permitted only for loopback mocks')
  }
  return parsed.hostname
}

function requiredEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim()
  if (!value) throw new Error(`missing required environment variable ${name}`)
  return value
}

function positiveInteger(env: NodeJS.ProcessEnv, name: string): number {
  const raw = requiredEnv(env, name)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`)
  return value
}

export interface CompileManifestOptions {
  root?: string
  env?: NodeJS.ProcessEnv
  imageDigests: Record<string, string>
  runtimeBundle: RuntimeBundleMetadata
  outputPath?: string
  now?: Date
}

export function buildManifest(options: CompileManifestOptions): ExperimentManifest {
  const root = options.root ?? findProjectRoot()
  const env = options.env ?? process.env
  const config = JSON.parse(readFileSync(resolve(root, 'configs/phase-minus-1.json'), 'utf8')) as SeedConfig
  const fixtures = compileAllFixtures(root)
  const modelId = requiredEnv(env, 'MEMLIFTER_MODEL_ID')
  const contextWindow = positiveInteger(env, 'MEMLIFTER_MODEL_CONTEXT_WINDOW')
  const maxOutputTokens = positiveInteger(env, 'MEMLIFTER_MODEL_MAX_OUTPUT_TOKENS')
  if (maxOutputTokens > contextWindow) throw new Error('model output cap must not exceed the context window')
  const tasks = config.tasks.map(task => {
    const digest = options.imageDigests[task.task_id]
    if (!digest || !/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error(`missing immutable Docker digest for ${task.task_id}`)
    return { ...task, image_digest: digest }
  })
  const unsigned = {
    schema_version: SCHEMA.manifest,
    experiment_id: config.experiment_id,
    generated_at: (options.now ?? new Date()).toISOString(),
    assignment_mode: 'fixed_fixture',
    pins: config.pins,
    gateway: {
      dialect: 'openai-completions',
      max_tokens_field: 'max_tokens',
      supports_developer: false,
      supports_reasoning: false,
      temperature: 0,
      upstream_hostname: upstreamHostname(requiredEnv(env, 'MEMLIFTER_UPSTREAM_BASE_URL')),
      model_id: modelId,
      context_window: contextWindow,
      max_output_tokens: maxOutputTokens,
    },
    budgets: {
      total_model_tokens: 65536,
      wall_clock_seconds: 5400,
      termination_grace_seconds: 15,
      memory_slot_tokens: 256,
      tokenizer: 'cl100k_base',
    },
    renderer: { name: 'memlifter-advisory-card', version: '0.1.0' },
    profile: {
      name: 'memlifter-l0',
      working_directory: '/app',
      uid: 10001,
      tools: ['bash', 'str_replace_editor'],
      disabled_capabilities: disabledCapabilities,
      sandbox_mode: 'danger-full-access',
      approval_policy: 'never',
    },
    tasks,
    logical_units: config.logical_units,
    fixtures: fixtures.map(({ content: _content, renderer: _renderer, tokenizer: _tokenizer, ...fixture }) => fixture),
    fixture_set_hash: canonicalHash(fixtures.map(({ content, ...descriptor }) => descriptor)),
    runtime_bundle: {
      uri: 'artifact://runtime/memlifter-runtime-v0.1.tar.gz',
      content_sha256: options.runtimeBundle.artifact_sha256,
      bytes: options.runtimeBundle.artifact_bytes,
      input_hash: options.runtimeBundle.input_hash,
    },
    pier_adapter: {
      name: 'memlifter-pier',
      version: '0.1.0',
      content_sha256: pierAdapterHash(root),
    },
    run_configuration: {
      serial: true,
      slot: 'first_pre_step_after_completed_tool_step',
      automatic_model_retries: false,
      runtime_registry_downloads: false,
      artifact_root: 'artifact://runs',
    },
  } satisfies Omit<ExperimentManifest, 'manifest_hash'>
  const manifest: ExperimentManifest = {
    ...unsigned,
    manifest_hash: canonicalHash(withoutVolatileFields(unsigned as unknown as Record<string, unknown>)),
  }
  assertManifest(manifest)
  return manifest
}

export function writeImmutableManifest(manifest: ExperimentManifest, path: string): void {
  const fd = openSync(path, 'wx', 0o444)
  try {
    writeFileSync(fd, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  } finally {
    closeSync(fd)
  }
  chmodSync(path, 0o444)
}
