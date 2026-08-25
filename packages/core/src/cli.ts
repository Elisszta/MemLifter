#!/usr/bin/env node
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { compileAllFixtures } from './fixtures.js'
import { buildManifest, writeImmutableManifest } from './manifest.js'
import { runPreflight } from './preflight.js'
import { replayRun } from './replay.js'
import { buildRuntimeBundle } from './runtime-bundle.js'
import { verifyL0 } from './verify.js'

function option(argv: string[], name: string): string | undefined {
  const equals = argv.find(value => value.startsWith(`${name}=`))
  if (equals !== undefined) return equals.slice(name.length + 1)
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : undefined
}

function imageDigests(argv: string[]): Record<string, string> {
  const result: Record<string, string> = {}
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index]
    let assignment: string | undefined
    if (value === '--image-digest') assignment = argv[index + 1]
    else if (value?.startsWith('--image-digest=')) assignment = value.slice('--image-digest='.length)
    if (assignment === undefined) continue
    const split = assignment.indexOf('=')
    if (split <= 0) throw new Error(`invalid image digest assignment: ${assignment}`)
    result[assignment.slice(0, split)] = assignment.slice(split + 1)
  }
  return result
}

async function main(argv: string[]): Promise<void> {
  const [command] = argv
  if (command === 'compile-fixtures') {
    const fixtures = compileAllFixtures()
    for (const fixture of fixtures) {
      process.stdout.write(`${fixture.task_id}/${fixture.arm}: ${fixture.token_count} tokens ${fixture.content_sha256}\n`)
    }
    return
  }
  if (command === 'compile-manifest') {
    const output = resolve(option(argv, '--output') ?? 'runs/manifest.json')
    mkdirSync(dirname(output), { recursive: true })
    const manifest = buildManifest({ imageDigests: imageDigests(argv), runtimeBundle: buildRuntimeBundle() })
    writeImmutableManifest(manifest, output)
    process.stdout.write(`${manifest.manifest_hash} ${output}\n`)
    return
  }
  if (command === 'preflight') {
    const report = await runPreflight({ staticOnly: argv.includes('--static') })
    for (const check of report.checks) process.stdout.write(`${check.passed ? 'PASS' : 'FAIL'} ${check.name}: ${check.detail}\n`)
    if (!report.passed) process.exitCode = 1
    return
  }
  if (command === 'build-runtime') {
    const bundle = buildRuntimeBundle()
    process.stdout.write(`${bundle.artifact_sha256} ${bundle.artifact_path}\n`)
    return
  }
  if (command === 'replay') {
    const run = argv[1]
    if (!run || run.startsWith('-')) throw new Error('usage: replay <run-directory> [--output <directory>]')
    const runDir = resolve(run)
    const output = resolve(option(argv, '--output') ?? `${runDir}/replay`)
    const result = replayRun(runDir, output)
    process.stdout.write(`${JSON.stringify(result.hashes)}\n`)
    return
  }
  if (command === 'verify-l0') {
    const root = resolve(argv[1] && !argv[1].startsWith('-') ? argv[1] : 'runs')
    const report = verifyL0(root)
    process.stdout.write(`${report.passed ? 'PASS' : 'FAIL'} ${resolve(root, 'l0-report.json')}\n`)
    if (!report.passed) process.exitCode = 1
    return
  }
  throw new Error(`unknown or not-yet-implemented command: ${command ?? '(missing)'}`)
}

main(process.argv.slice(2)).catch(error => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
