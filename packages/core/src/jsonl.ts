import { closeSync, mkdirSync, openSync, readFileSync, writeSync, fsyncSync } from 'node:fs'
import { dirname } from 'node:path'
import { canonicalJson } from './canonical.js'

export interface JsonlReadResult<T> {
  records: T[]
  torn_tail: boolean
}

export function readStrictJsonl<T = Record<string, unknown>>(path: string): JsonlReadResult<T> {
  const bytes = readFileSync(path)
  if (bytes.length === 0) return { records: [], torn_tail: false }
  const text = bytes.toString('utf8')
  const terminated = text.endsWith('\n')
  const rows = text.split('\n')
  if (terminated) rows.pop()
  const completeRows = terminated ? rows : rows.slice(0, -1)
  const records: T[] = []
  for (let index = 0; index < completeRows.length; index += 1) {
    const row = completeRows[index]
    if (row === undefined || row.length === 0) throw new Error(`${path}: empty committed JSONL line ${index + 1}`)
    try {
      records.push(JSON.parse(row) as T)
    } catch (error) {
      throw new Error(`${path}: invalid committed JSONL line ${index + 1}`, { cause: error })
    }
  }
  if (!terminated && rows.length > 0) {
    const tail = rows.at(-1)
    if (tail === undefined || tail.length === 0) throw new Error(`${path}: invalid final JSONL state`)
  }
  return { records, torn_tail: !terminated }
}

export class CanonicalJsonlWriter {
  readonly #fd: number
  #closed = false

  constructor(path: string, mode = 0o600) {
    mkdirSync(dirname(path), { recursive: true })
    this.#fd = openSync(path, 'ax', mode)
  }

  append(value: unknown, durable = false): void {
    if (this.#closed) throw new Error('cannot append to a closed JSONL writer')
    const row = Buffer.from(`${canonicalJson(value)}\n`, 'utf8')
    let offset = 0
    while (offset < row.length) offset += writeSync(this.#fd, row, offset, row.length - offset)
    if (durable) fsyncSync(this.#fd)
  }

  sync(): void {
    if (!this.#closed) fsyncSync(this.#fd)
  }

  close(): void {
    if (this.#closed) return
    fsyncSync(this.#fd)
    closeSync(this.#fd)
    this.#closed = true
  }
}
