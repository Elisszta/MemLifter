import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { previousStepCompletedWithTool } from '../src/index.js'

describe('exposure slot', () => {
  it('opens only after a completed previous step that persisted a tool result', () => {
    const events = [
      { seq: 0, type: 'step/start', data: { turn: 1, step: 0 } },
      { seq: 1, type: 'tool/result', data: { turn: 1, step: 0 } },
      { seq: 2, type: 'step/end', data: { turn: 1, step: 0 } },
    ] as unknown as SessionEvent[]
    expect(previousStepCompletedWithTool(events, 1, 1)).toBe(true)
    expect(previousStepCompletedWithTool(events, 1, 0)).toBe(false)
    expect(previousStepCompletedWithTool(events, 2, 1)).toBe(false)
  })

  it('does not open on a result that has not reached step/end', () => {
    const events = [
      { seq: 0, type: 'tool/result', data: { turn: 1, step: 0 } },
    ] as unknown as SessionEvent[]
    expect(previousStepCompletedWithTool(events, 1, 1)).toBe(false)
  })
})

