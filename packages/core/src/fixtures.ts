import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { getEncoding } from 'js-tiktoken'
import { canonicalHash, sha256Text } from './canonical.js'
import { findProjectRoot } from './project.js'
import type { Arm, FixtureDescriptor } from './types.js'

export const FIXTURE_TOKEN_COUNT = 256 as const
export const TOKENIZER = 'cl100k_base' as const
export const RENDERER = 'memlifter-advisory-card@0.1.0' as const

const rendererPrefix = [
  '[Experiment context]',
  'Authority: advisory context; the task instructions and repository evidence remain authoritative.',
  'Placement: after the first completed tool step.',
  '',
  'Procedure:',
].join('\n')

const rendererSuffix = [
  '',
  'Apply this only when supported by the checked-out repository. Preserve contrary evidence and report uncertainty.',
].join('\n')

const forbiddenPatterns: Array<[RegExp, string]> = [
  [/\b(?:control|treatment|propensity|random seed|uplift|score)\b/i, 'assignment metadata'],
  [/(?:solution[\\/]|reference patch|hidden test)/i, 'reference material'],
  [/(?:authorization\s*:|api[_ -]?key|bearer\s+[a-z0-9])/i, 'credential material'],
]

export interface CompiledFixture extends FixtureDescriptor {
  renderer: typeof RENDERER
  tokenizer: typeof TOKENIZER
  content: string
}

export function countCl100kTokens(content: string): number {
  return getEncoding(TOKENIZER).encode(content).length
}

function renderBody(body: string): string {
  return `${rendererPrefix}\n${body.trim()}\n${rendererSuffix}`
}

function padToExactTokens(input: string, target: number): string {
  const encoding = getEncoding(TOKENIZER)
  const count = (value: string): number => encoding.encode(value).length
  const baseCount = count(input)
  if (baseCount > target) throw new Error(`fixture renderer produced ${baseCount} tokens, above ${target}`)
  if (baseCount === target) return input
  const pressurePrefix = '\nNeutral slot-pressure marker:'
  for (let repetitions = 0; repetitions <= target * 2; repetitions += 1) {
    const candidate = `${input}${pressurePrefix}${' note'.repeat(repetitions)}`
    const tokens = count(candidate)
    if (tokens === target) return candidate
    if (tokens > target + 4) break
  }
  throw new Error(`unable to pad fixture from ${baseCount} to exactly ${target} ${TOKENIZER} tokens`)
}

export function assertFixtureSafe(content: string): void {
  for (const [pattern, label] of forbiddenPatterns) {
    if (pattern.test(content)) throw new Error(`fixture contains forbidden ${label}: ${pattern}`)
  }
}

export function compileFixture(taskId: string, arm: Arm, source: string): CompiledFixture {
  const content = padToExactTokens(renderBody(source), FIXTURE_TOKEN_COUNT)
  assertFixtureSafe(content)
  const tokenCount = countCl100kTokens(content)
  if (tokenCount !== FIXTURE_TOKEN_COUNT) throw new Error(`fixture token parity failure: ${tokenCount}`)
  return {
    task_id: taskId,
    arm,
    uri: `artifact://fixtures/${taskId}.${arm}.txt`,
    content_sha256: sha256Text(content),
    token_count: FIXTURE_TOKEN_COUNT,
    renderer: RENDERER,
    tokenizer: TOKENIZER,
    content,
  }
}

export function compileAllFixtures(root = findProjectRoot()): CompiledFixture[] {
  const sourceDir = resolve(root, 'fixtures/source')
  const outputDir = resolve(root, 'fixtures/compiled')
  mkdirSync(outputDir, { recursive: true })
  const entries: Array<[string, Arm]> = [
    ['anko-default-function-arguments', 'control'],
    ['anko-default-function-arguments', 'treatment'],
    ['happy-dom-abort-pending-body-reads', 'control'],
    ['happy-dom-abort-pending-body-reads', 'treatment'],
  ]
  const fixtures = entries.map(([taskId, arm]) => {
    const sourcePath = join(sourceDir, `${taskId}.${arm}.md`)
    return compileFixture(taskId, arm, readFileSync(sourcePath, 'utf8'))
  })
  for (const fixture of fixtures) {
    const filename = basename(fixture.uri)
    const outputPath = join(outputDir, filename)
    if (!existsSync(outputPath) || readFileSync(outputPath, 'utf8') !== fixture.content) {
      writeFileSync(outputPath, fixture.content, { encoding: 'utf8', mode: 0o644 })
    }
  }
  const index = {
    schema_version: 'memlifter.fixture-index.v0.1',
    renderer: RENDERER,
    tokenizer: TOKENIZER,
    fixtures,
    fixture_set_hash: canonicalHash(fixtures.map(({ content, ...descriptor }) => descriptor)),
  }
  writeFileSync(join(outputDir, 'index.json'), `${JSON.stringify(index, null, 2)}\n`, 'utf8')
  return fixtures
}

export function readCompiledFixtures(root = findProjectRoot()): CompiledFixture[] {
  const value = JSON.parse(readFileSync(resolve(root, 'fixtures/compiled/index.json'), 'utf8')) as { fixtures?: unknown }
  if (!Array.isArray(value.fixtures)) throw new Error('compiled fixture index has no fixtures array')
  return value.fixtures as CompiledFixture[]
}
