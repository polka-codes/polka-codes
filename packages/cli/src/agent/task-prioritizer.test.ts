import { expect, test } from 'bun:test'
import { TaskPrioritizer } from './task-prioritizer'
import { Priority, type Task } from './types'

test('a newly discovered task gets a higher priority after repeated successes on the same file', () => {
  const prioritizer = new TaskPrioritizer()
  const initialTask: Task = {
    id: 'lint-1',
    title: 'Fix lint issues',
    description: 'Fix lint issues in the CLI',
    type: 'bugfix',
    priority: Priority.LOW,
    complexity: 'low',
    estimatedTime: 2,
    status: 'pending',
    workflow: 'code',
    workflowInput: {},
    dependencies: [],
    files: ['src/cli.ts'],
    createdAt: Date.now(),
    retryCount: 0,
  }
  const unrelated = { ...initialTask, id: 'lint-8', files: ['src/config.ts'] }
  const recurring = { ...initialTask, id: 'lint-9' }
  const discovered = [unrelated, recurring]

  for (let i = 1; i <= 5; i++) prioritizer.recordSuccess({ ...initialTask, id: `lint-${i}` })
  expect(prioritizer.prioritizeTasks(discovered)).toEqual(discovered)

  prioritizer.recordSuccess({ ...initialTask, id: 'lint-6' })
  expect(prioritizer.prioritizeTasks(discovered)).toEqual([{ ...recurring, priority: Priority.LOW + 150 }, unrelated])
  expect(recurring.priority).toBe(Priority.LOW)
})
