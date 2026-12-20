import { expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentStateManager } from './state-manager'
import type { ExecutionRecord } from './types'

const record = {
  taskId: 'first',
  taskType: 'review',
  success: true,
  duration: 100,
  estimatedTime: 5,
  actualTime: 2,
  timestamp: 1,
} satisfies ExecutionRecord

test('independent writers preserve history and reject malformed stored records', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'polka-history-'))
  const file = join(directory, 'task-history.json')
  try {
    const manager = new AgentStateManager(directory, 'first')
    await manager.appendHistory(record)
    const moduleUrl = new URL('./state-manager.ts', import.meta.url).href
    const script = `import { AgentStateManager } from ${JSON.stringify(moduleUrl)}
      await new AgentStateManager(process.argv[1],process.argv[2]).appendHistory({ ...${JSON.stringify(record)}, taskId: process.argv[2] })`
    const writers = ['second', 'third', 'fourth'].map((id) => Bun.spawn([process.execPath, '-e', script, directory, id]))
    expect(await Promise.all(writers.map((child) => child.exited))).toEqual([0, 0, 0])
    const saved = JSON.parse(await readFile(file, 'utf8'))
    expect(saved).toHaveLength(4)
    for (const taskId of ['first', 'second', 'third', 'fourth']) {
      expect(saved).toContainEqual({ ...record, taskId })
    }
    for (const invalid of ['{', '[{}]']) {
      await writeFile(file, invalid)
      await expect(manager.appendHistory(record)).rejects.toThrow()
      expect(await readFile(file, 'utf8')).toBe(invalid)
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
