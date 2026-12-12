import { expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TaskHistory } from './task-history'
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
    await new TaskHistory(directory).add(record)
    const moduleUrl = new URL('./task-history.ts', import.meta.url).href
    const script = `import { TaskHistory } from ${JSON.stringify(moduleUrl)}
      await new TaskHistory(process.argv[1]).add({ ...${JSON.stringify(record)}, taskId: process.argv[2] })`
    const writers = ['second', 'third', 'fourth'].map((id) => Bun.spawn([process.execPath, '-e', script, directory, id]))
    expect(await Promise.all(writers.map((child) => child.exited))).toEqual([0, 0, 0])
    const history = new TaskHistory(directory)
    await history.load()
    expect(
      history
        .findByType('review')
        .map((item) => item.taskId)
        .sort(),
    ).toEqual(['first', 'fourth', 'second', 'third'])
    for (const invalid of ['{', '[{}]']) {
      await writeFile(file, invalid)
      await expect(history.add(record)).rejects.toThrow()
      expect(await readFile(file, 'utf8')).toBe(invalid)
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
