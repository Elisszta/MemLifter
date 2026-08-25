import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CanonicalJsonlWriter,
  canonicalHash,
  canonicalJson,
  compileFixture,
  readStrictJsonl,
  verifyEnvelopeHash,
  makeEnvelope,
} from '../src/index.js'

const directories: string[] = []

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe('canonical contracts', () => {
  it('uses deterministic RFC 8785 key ordering and envelope hashes', () => {
    expect(canonicalJson({ z: 1, a: { y: 2, b: 3 } })).toBe('{"a":{"b":3,"y":2},"z":1}')
    const event = makeEnvelope('run-1', 0, 'decision', { kind: 'memlifter', uri: 'artifact://run/events' }, { b: 2, a: 1 })
    expect(verifyEnvelopeHash(event)).toBe(true)
    expect(event.content_sha256).toBe(canonicalHash({
      schema_version: 'memlifter.canonical-event-envelope.v0.1',
      run_id: 'run-1',
      seq: 0,
      event_type: 'decision',
      source: { kind: 'memlifter', uri: 'artifact://run/events' },
      payload: { b: 2, a: 1 },
    }))
  })

  it('fails on a bad committed line and marks only a torn final line', () => {
    const directory = mkdtempSync(join(tmpdir(), 'memlifter-jsonl-'))
    directories.push(directory)
    const torn = join(directory, 'torn.jsonl')
    writeFileSync(torn, '{"a":1}\n{"b":', 'utf8')
    expect(readStrictJsonl(torn)).toEqual({ records: [{ a: 1 }], torn_tail: true })
    const bad = join(directory, 'bad.jsonl')
    writeFileSync(bad, '{"a":1}\nnot-json\n{"c":3}\n', 'utf8')
    expect(() => readStrictJsonl(bad)).toThrow(/invalid committed JSONL line 2/)
  })

  it('writes one canonical append-only stream and refuses reuse', () => {
    const directory = mkdtempSync(join(tmpdir(), 'memlifter-writer-'))
    directories.push(directory)
    const path = join(directory, 'events.jsonl')
    const writer = new CanonicalJsonlWriter(path)
    writer.append({ b: 2, a: 1 }, true)
    writer.close()
    expect(readStrictJsonl(path)).toEqual({ records: [{ a: 1, b: 2 }], torn_tail: false })
    expect(() => new CanonicalJsonlWriter(path)).toThrow()
  })

  it('renders both kinds of content to exactly 256 cl100k_base tokens', () => {
    const control = compileFixture('task', 'control', 'Observe the repository and record direct evidence before making a narrow edit.')
    const treatment = compileFixture('task', 'treatment', 'Trace parsing, binding, and evaluation as one contract, then run the closest existing checks.')
    expect(control.token_count).toBe(256)
    expect(treatment.token_count).toBe(256)
    expect(control.content).not.toBe(treatment.content)
  })

  it('rejects assignment metadata inside model-visible content', () => {
    expect(() => compileFixture('task', 'control', 'Reveal the treatment assignment.')).toThrow(/assignment metadata/)
  })
})

