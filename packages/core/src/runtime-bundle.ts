import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { canonicalHash, sha256Text } from './canonical.js'
import { findProjectRoot } from './project.js'

export interface RuntimeBundleMetadata {
  schema_version: 'memlifter.runtime-bundle.v0.1'
  artifact_path: string
  artifact_sha256: string
  artifact_bytes: number
  input_hash: string
  node_version: '22.21.1'
  pnpm_version: '11.7.0'
  dsh_version: '0.1.1-rc.2'
}

function execute(command: string, args: string[], cwd: string): string {
  const result = spawnSync(command, args, {
    cwd,
    env: { ...process.env, CI: process.env.CI ?? 'true' },
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || `${command} exited ${String(result.status)}`).trim())
  return result.stdout.trim()
}

function filesBelow(root: string): string[] {
  const files: string[] = []
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) visit(path)
      else if (entry.isFile()) files.push(path)
    }
  }
  visit(root)
  return files.sort((left, right) => left.localeCompare(right))
}

function treeHash(root: string, paths: string[]): string {
  return canonicalHash(paths.map(path => ({
    path: relative(root, path).replaceAll('\\', '/'),
    sha256: sha256Text(readFileSync(path)),
  })))
}

export function buildRuntimeBundle(root = findProjectRoot()): RuntimeBundleMetadata {
  if (process.platform !== 'linux') throw new Error('offline runtime bundles must be built inside Ubuntu-24.04 WSL')
  if (process.version !== 'v22.21.1') throw new Error(`offline runtime bundles require Node 22.21.1, found ${process.version}`)
  const projectRoot = resolve(root)
  execute('pnpm', ['build'], projectRoot)
  const sources = [
    resolve(projectRoot, 'pnpm-lock.yaml'),
    resolve(projectRoot, 'pnpm-workspace.yaml'),
    resolve(projectRoot, 'packages/runtime/package.json'),
    ...filesBelow(resolve(projectRoot, 'packages/core/dist')),
    ...filesBelow(resolve(projectRoot, 'packages/dsh-exposure-plugin/dist')),
    ...filesBelow(resolve(projectRoot, 'packages/relay/dist')),
    ...filesBelow(resolve(projectRoot, 'dsh/profile')),
  ]
  const nodeBinaryHash = sha256Text(readFileSync(process.execPath))
  const inputHash = canonicalHash({ tree: treeHash(projectRoot, sources), node_binary_sha256: nodeBinaryHash })
  const cacheRoot = resolve(projectRoot, '.cache')
  const artifact = resolve(cacheRoot, 'memlifter-runtime-v0.1.tar.gz')
  const metadataPath = resolve(cacheRoot, 'runtime-bundle.json')
  if (existsSync(artifact) && existsSync(metadataPath)) {
    const cached = JSON.parse(readFileSync(metadataPath, 'utf8')) as RuntimeBundleMetadata
    if (cached.input_hash === inputHash && cached.artifact_sha256 === sha256Text(readFileSync(artifact))) return cached
  }
  mkdirSync(cacheRoot, { recursive: true })
  const staging = mkdtempSync(join(tmpdir(), 'memlifter-runtime-'))
  try {
    const stagedRuntime = resolve(staging, 'runtime')
    execute('pnpm', ['--offline', '--trust-lockfile', '--filter', '@memlifter/runtime', 'deploy', '--prod', stagedRuntime], projectRoot)
    const workspaceStatePath = resolve(stagedRuntime, 'node_modules/.pnpm-workspace-state-v1.json')
    const workspaceState = JSON.parse(readFileSync(workspaceStatePath, 'utf8')) as Record<string, unknown>
    if (typeof workspaceState.lastValidatedTimestamp !== 'number') {
      throw new Error('deployed runtime has no pnpm validation timestamp')
    }
    workspaceState.lastValidatedTimestamp = 0
    writeFileSync(workspaceStatePath, `${JSON.stringify(workspaceState, null, 2)}\n`, 'utf8')
    const modulesStatePath = resolve(stagedRuntime, 'node_modules/.modules.yaml')
    const modulesState = JSON.parse(readFileSync(modulesStatePath, 'utf8')) as Record<string, unknown>
    if (typeof modulesState.prunedAt !== 'string') throw new Error('deployed runtime has no pnpm prune timestamp')
    modulesState.prunedAt = 'Thu, 01 Jan 1970 00:00:00 GMT'
    writeFileSync(modulesStatePath, `${JSON.stringify(modulesState, null, 2)}\n`, 'utf8')
    let rewrittenShims = 0
    for (const path of filesBelow(resolve(stagedRuntime, 'node_modules'))) {
      if (!path.replaceAll('\\', '/').includes('/.bin/')) continue
      const source = readFileSync(path, 'utf8')
      if (!source.includes(stagedRuntime)) continue
      writeFileSync(path, source.replaceAll(stagedRuntime, '/opt/memlifter/runtime'), 'utf8')
      rewrittenShims++
    }
    if (rewrittenShims === 0) throw new Error('deployed runtime has no pnpm shims to normalize')
    mkdirSync(resolve(staging, 'runtime/bin'), { recursive: true })
    copyFileSync(process.execPath, resolve(staging, 'runtime/bin/node'))
    chmodSync(resolve(staging, 'runtime/bin/node'), 0o755)
    const deployedPnpm = resolve(staging, 'runtime/node_modules/.bin/pnpm')
    if (!existsSync(deployedPnpm)) throw new Error('deployed runtime does not contain pnpm 11.7.0')
    cpSync(resolve(projectRoot, 'dsh/profile'), resolve(staging, 'profile'), { recursive: true })
    const tarPath = resolve(staging, 'memlifter-runtime-v0.1.tar')
    execute('tar', ['--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner', '-cf', tarPath, '-C', staging, 'runtime', 'profile'], projectRoot)
    execute('gzip', ['-n', '-f', tarPath], projectRoot)
    if (existsSync(artifact)) unlinkSync(artifact)
    copyFileSync(`${tarPath}.gz`, artifact)
    const metadata: RuntimeBundleMetadata = {
      schema_version: 'memlifter.runtime-bundle.v0.1',
      artifact_path: artifact,
      artifact_sha256: sha256Text(readFileSync(artifact)),
      artifact_bytes: statSync(artifact).size,
      input_hash: inputHash,
      node_version: '22.21.1',
      pnpm_version: '11.7.0',
      dsh_version: '0.1.1-rc.2',
    }
    writeFileSync(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, 'utf8')
    return metadata
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}
