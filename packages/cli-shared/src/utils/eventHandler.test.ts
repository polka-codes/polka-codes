import { describe, expect, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import { TaskEventKind, UsageMeter } from '@polka-codes/core'
import { logGlobalToolCallStats, printEvent, type ToolCallStats } from './eventHandler'

class TestStream extends PassThrough {
  output = ''
  _write(chunk: any, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.output += chunk.toString()
    callback()
  }
}

describe('eventHandler', () => {
  test('interleaved workflows keep task and cumulative totals separate', () => {
    const stream = new TestStream()
    const totals: ToolCallStats = new Map()
    const first = printEvent(1, new UsageMeter(), stream, totals)
    const second = printEvent(1, new UsageMeter(), new TestStream(), new Map())
    first({ kind: TaskEventKind.ToolUse, tool: 'first', params: {} })
    second({ kind: TaskEventKind.StartTask, systemPrompt: 'sys' })
    second({ kind: TaskEventKind.ToolUse, tool: 'second', params: {} })
    stream.output = ''
    first({ kind: TaskEventKind.EndTask, exitReason: { type: 'Exit', message: 'done', messages: [] } })
    expect(stream.output).toContain('first')
    expect(stream.output).not.toContain('second')
    expect([...totals.keys()]).toEqual(['first'])
  })

  test('should not double count stats when logGlobalToolCallStats is called after EndTask', () => {
    const stream = new TestStream()
    const usageMeter = { getUsageText: () => '' } as any

    const handleEvent = printEvent(1, usageMeter, stream)

    // Task 1
    handleEvent({ kind: TaskEventKind.StartTask, systemPrompt: 'sys' })
    handleEvent({ kind: TaskEventKind.ToolUse, tool: 'test-tool', params: {} })
    handleEvent({ kind: TaskEventKind.ToolReply, tool: 'test-tool', content: { type: 'text', value: 'ok' } })
    handleEvent({
      kind: TaskEventKind.EndTask,
      exitReason: { type: 'Exit', message: 'done', messages: [] },
    })

    // Clear output to focus on global stats
    stream.output = ''

    logGlobalToolCallStats(stream)

    expect(stream.output).toMatchSnapshot()
  })

  test('should not log global tool call stats when verbose < 0 (silent mode)', () => {
    const stream = new TestStream()
    const usageMeter = { getUsageText: () => '' } as any

    const handleEvent = printEvent(1, usageMeter, stream)

    // Generate some tool call stats
    handleEvent({ kind: TaskEventKind.StartTask, systemPrompt: 'sys' })
    handleEvent({ kind: TaskEventKind.ToolUse, tool: 'test-tool', params: {} })
    handleEvent({ kind: TaskEventKind.ToolReply, tool: 'test-tool', content: { type: 'text', value: 'ok' } })
    handleEvent({
      kind: TaskEventKind.EndTask,
      exitReason: { type: 'Exit', message: 'done', messages: [] },
    })

    // Clear output to focus on global stats
    stream.output = ''

    // Call with verbose < 0 (silent mode)
    logGlobalToolCallStats(stream, -1)

    // Should not output anything
    expect(stream.output).toBe('')
  })
})
