import { expect, spyOn, test } from 'bun:test'
import { MetricsCollector } from './metrics'

test('task metrics count attempts immediately and average only finished durations in minutes', async () => {
  let now = 0
  const clock = spyOn(Date, 'now').mockImplementation(() => now)
  try {
    const metrics = new MetricsCollector()
    expect(
      await metrics.measureTask(async () => {
        now += 60_000
        return true
      }),
    ).toBe(true)
    const snapshot = metrics.getMetrics()
    expect(
      await metrics.measureTask(async () => {
        now += 180_000
        expect(metrics.getMetrics()).toMatchObject({
          totalTasks: 2,
          tasksCompleted: 1,
          tasksFailed: 0,
          successRate: 100,
          averageTaskTime: 1,
        })
        return false
      }),
    ).toBe(false)
    expect(metrics.getMetrics()).toMatchObject({
      totalTasks: 2,
      tasksCompleted: 1,
      tasksFailed: 1,
      successRate: 50,
      averageTaskTime: 2,
      totalExecutionTime: 240_000,
    })
    expect(snapshot.totalTasks).toBe(1)
  } finally {
    clock.mockRestore()
  }
})

test('a rejected task is recorded as failed and its error is preserved', async () => {
  const metrics = new MetricsCollector()
  await expect(
    metrics.measureTask(async () => {
      throw new Error('task failed')
    }),
  ).rejects.toThrow('task failed')
  expect(metrics.getMetrics()).toMatchObject({ totalTasks: 1, tasksFailed: 1, successRate: 0 })
})
