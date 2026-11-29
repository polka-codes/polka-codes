import { describe, expect, it } from 'bun:test'
import { createContext } from '@polka-codes/core'
import { Priority } from './constants'
import { createPlan } from './planner'
import type { Task } from './types'

describe('Planner', () => {
  const { logger } = createContext({})
  let taskIdCounter = 0

  const createMockTask = (overrides?: Partial<Task>): Task => ({
    id: `task-${taskIdCounter++}`,
    title: 'Test task',
    description: 'Test description',
    type: 'bugfix',
    priority: Priority.MEDIUM,
    complexity: 'medium',
    estimatedTime: 30,
    status: 'pending',
    workflow: 'code',
    workflowInput: {},
    dependencies: [],
    files: [],
    createdAt: Date.now(),
    retryCount: 0,
    ...overrides,
  })

  describe('createPlan', () => {
    it('should create a plan from tasks', () => {
      const tasks = [createMockTask({ title: 'Task 1', estimatedTime: 30 }), createMockTask({ title: 'Task 2', estimatedTime: 45 })]

      const plan = createPlan('Test goal', tasks, logger)

      expect(plan.goal).toBe('Test goal')
      expect(plan.tasks).toHaveLength(2)
      expect(plan.estimatedTime).toBe(75)
      expect(plan.executionOrder).toBeDefined()
      expect(plan.dependencies).toBeDefined()
    })

    it('should calculate total estimated time', () => {
      const tasks = [createMockTask({ estimatedTime: 30 }), createMockTask({ estimatedTime: 45 }), createMockTask({ estimatedTime: 60 })]

      const plan = createPlan('Test', tasks, logger)

      expect(plan.estimatedTime).toBe(135)
    })

    it('should identify risks', () => {
      // Create tasks that will have IDs task-0 through task-5
      const depTasks = Array.from({ length: 6 }, () => createMockTask())

      const tasks = [
        ...depTasks, // Include the dependency tasks in the plan
        createMockTask({
          dependencies: depTasks.map((t) => t.id),
        }),
        createMockTask({ estimatedTime: 150 }),
        createMockTask({
          priority: Priority.CRITICAL,
          complexity: 'high',
        }),
      ]

      const plan = createPlan('Test', tasks, logger)

      expect(plan.risks.length).toBeGreaterThan(0)
      expect(plan.risks.some((r) => r.includes('has 6 dependencies'))).toBe(true)
      expect(plan.risks.some((r) => r.includes('long estimated time'))).toBe(true)
      expect(plan.risks.some((r) => r.includes('high-complexity'))).toBe(true)
    })

    it('should generate high-level plan description', () => {
      const tasks = [createMockTask({ type: 'bugfix', title: 'Fix bug' }), createMockTask({ type: 'feature', title: 'Add feature' })]

      const plan = createPlan('Test goal', tasks, logger)

      expect(plan.highLevelPlan).toContain('Test goal')
      expect(plan.highLevelPlan).toContain('2 task')
      expect(plan.highLevelPlan).toContain('bugfix')
      expect(plan.highLevelPlan).toContain('feature')
    })

    it('should extract dependency graph', () => {
      const task1 = createMockTask({ id: 'task-1', dependencies: [] })
      const task2 = createMockTask({ id: 'task-2', dependencies: ['task-1'] })

      const plan = createPlan('Test', [task1, task2], logger)

      expect(plan.dependencies['task-2']).toEqual(['task-1'])
    })

    it('should resolve dependency titles to IDs', () => {
      const tasks = [
        createMockTask({ id: 'task-1', title: 'First task', dependencies: [] }),
        createMockTask({
          id: 'task-2',
          title: 'Second task',
          dependencies: ['First task'],
        }),
      ]

      const plan = createPlan('Test', tasks, logger)

      expect(plan.tasks[1].dependencies).toEqual(['task-1'])
    })

    it('rejects a plan with a missing prerequisite', () => {
      const tasks = [
        createMockTask({
          title: 'Task',
          dependencies: ['Non-existent task'],
        }),
      ]

      expect(() => createPlan('Test', tasks, logger)).toThrow('Unknown prerequisite "Non-existent task" for task "Task".')
    })

    it('requires IDs when a prerequisite title is ambiguous', () => {
      const first = createMockTask({ title: 'Update fixture' })
      const second = createMockTask({ title: first.title })
      const verify = createMockTask({ title: 'Verify result', dependencies: [first.title] })

      expect(() => createPlan('Test', [first, second, verify], logger)).toThrow('Ambiguous prerequisite "Update fixture"')
      const plan = createPlan('Test', [first, second, { ...verify, dependencies: [second.id] }], logger)
      expect(plan.executionOrder).toEqual([[first.id, second.id], [verify.id]])
    })

    it('should create phases for tasks with no dependencies', () => {
      const tasks = [createMockTask({ id: 'task-1', dependencies: [] }), createMockTask({ id: 'task-2', dependencies: [] })]

      const plan = createPlan('Test', tasks, logger)

      expect(plan.executionOrder).toHaveLength(1)
      expect(plan.executionOrder[0]).toHaveLength(2)
    })

    it('should handle task dependencies correctly', () => {
      const tasks = [
        createMockTask({ id: 'task-1', title: 'Prepare the fixture' }),
        createMockTask({ id: 'task-2', title: 'Update the command', dependencies: ['task-1'] }),
        createMockTask({ id: 'task-3', title: 'Update the docs', dependencies: ['task-1'] }),
        createMockTask({ id: 'task-4', title: 'Verify the command', dependencies: ['task-2', 'task-3'] }),
      ]

      const plan = createPlan('Test', tasks, logger)

      expect(plan.executionOrder).toEqual([['task-1'], ['task-2', 'task-3'], ['task-4']])
      expect(plan.highLevelPlan.split('\n').slice(-3)).toEqual([
        '- Phase 1: Prepare the fixture',
        '- Phase 2: Update the command, Update the docs',
        '- Phase 3: Verify the command',
      ])
    })

    it('should detect circular dependencies', () => {
      const tasks = [createMockTask({ id: 'task-1', dependencies: ['task-2'] }), createMockTask({ id: 'task-2', dependencies: ['task-1'] })]

      // Should throw error for circular dependencies
      expect(() => createPlan('Test', tasks, logger)).toThrow('Circular dependency')
    })
  })
})
