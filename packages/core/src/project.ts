import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

export function findProjectRoot(start = process.cwd()): string {
  let cursor = resolve(start)
  for (;;) {
    if (existsSync(resolve(cursor, 'pnpm-workspace.yaml'))) return cursor
    const parent = dirname(cursor)
    if (parent === cursor) throw new Error(`cannot find MemLifter project root from ${start}`)
    cursor = parent
  }
}

