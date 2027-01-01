import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { createContext } from '@polka-codes/core'
import { Priority } from './constants'
import { createPlan } from './planner'
import { createTask } from './test-fixtures'
import type { Plan } from './types'
import { WorkingSpace } from './working-space'

describe('WorkingSpace', () => {
  let workingSpace: WorkingSpace
  let testDir: string
  const { logger } = createContext({})

  beforeEach(async () => {
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'working-space-test-'))
    workingSpace = new WorkingSpace(testDir, logger)
    await workingSpace.initialize()
  })

  afterEach(async () => {
    await fs.rm(testDir, { recursive: true, force: true })
  })

  describe('initialize', () => {
    it('should create directory structure', async () => {
      const plansDir = path.join(testDir, 'plans')
      const tasksDir = path.join(testDir, 'tasks')
      const pendingDir = path.join(tasksDir, 'pending')
      const completedDir = path.join(tasksDir, 'completed')
      const logsDir = path.join(testDir, 'logs')

      // Check directories exist by trying to read them
      await expect(fs.readdir(plansDir)).resolves.toBeDefined()
      await expect(fs.readdir(pendingDir)).resolves.toBeDefined()
      await expect(fs.readdir(completedDir)).resolves.toBeDefined()
      await expect(fs.readdir(logsDir)).resolves.toBeDefined()
    })

    it('should handle existing directories', async () => {
      // Initialize again - should not throw
      await workingSpace.initialize()

      const plansDir = path.join(testDir, 'plans')
      // Just verify directory exists by reading it
      const files = await fs.readdir(plansDir)
      expect(Array.isArray(files)).toBe(true)
    })
  })

  describe('savePlan', () => {
    it('saves task details in execution order even when the goal lists a dependent task first', async () => {
      const prepare = createTask({ title: 'Prepare fixtures' })
      const verify = createTask({ title: 'Verify fixtures', dependencies: [prepare.id] })
      await workingSpace.savePlan(createPlan('Check fixtures', [verify, prepare], logger))

      const plansDir = path.join(testDir, 'plans')
      const [file] = await fs.readdir(plansDir)
      const markdown = await fs.readFile(path.join(plansDir, file), 'utf8')
      expect(markdown.match(/^# Task: .+$/gm)).toEqual(['# Task: Prepare fixtures', '# Task: Verify fixtures'])
    })

    it('should sanitize filename', async () => {
      const plan: Plan = {
        goal: 'Test Goal with Special Chars! @#$%',
        highLevelPlan: 'Test',
        phases: [],
        estimatedTime: 5,
        risks: [],
      }

      await workingSpace.savePlan(plan)

      const plansDir = path.join(testDir, 'plans')
      const files = await fs.readdir(plansDir)
      expect(files.length).toBe(1)
      expect(files[0]).toMatch(/\.md$/)
      expect(files[0]).not.toContain('!')
      expect(files[0]).not.toContain('@')
    })
  })

  describe('createPendingTask', () => {
    it('should create task file in pending directory', async () => {
      const task = createTask({
        id: 'task-1',
        type: 'feature',
        title: 'Test task',
        description: 'Test description',
        priority: Priority.HIGH,
      })

      await workingSpace.createPendingTask(task)

      const pendingDir = path.join(testDir, 'tasks', 'pending')
      const files = await fs.readdir(pendingDir)
      expect(files.length).toBe(1)
      expect(files[0]).toMatch(/task-1-test-task/)
    })

    it('should include task metadata in markdown', async () => {
      const task = createTask({
        id: 'task-2',
        title: 'Fix bug',
        description: 'Important fix',
        priority: Priority.CRITICAL,
        files: ['src/test.ts'],
        workflow: 'fix',
      })

      await workingSpace.createPendingTask(task)

      const pendingDir = path.join(testDir, 'tasks', 'pending')
      const files = await fs.readdir(pendingDir)
      const content = await fs.readFile(path.join(pendingDir, files[0]), 'utf-8')

      expect(content).toContain('# Task: Fix bug')
      expect(content).toContain('**Type:** bugfix')
      expect(content).toContain('**Priority:** 1000')
      expect(content).toContain('**Status:** pending')
      expect(content).toContain('src/test.ts')
    })
  })

  describe('discoverPendingTasks', () => {
    it('should return empty array when no tasks', async () => {
      const tasks = await workingSpace.discoverPendingTasks()
      expect(tasks).toEqual([])
    })

    it('should discover pending tasks', async () => {
      const task = createTask({ id: 'task-3', type: 'feature', title: 'Discover me' })

      await workingSpace.createPendingTask(task)

      const tasks = await workingSpace.discoverPendingTasks()
      expect(tasks.length).toBe(1)
      expect(tasks[0].id).toBe('task-3')
      expect(tasks[0].title).toBe('Discover me')
    })

    it('should parse task properties correctly from markdown', async () => {
      const task = createTask({
        id: 'task-parse-test',
        title: 'Parse Test Task',
        description: 'Keep ## literals in a detailed description for testing parsing',
        priority: Priority.CRITICAL,
        dependencies: ['task-1', 'task-2'],
        files: ['src/file1.ts', 'src/file2.ts'],
        workflow: 'fix',
      })

      await workingSpace.createPendingTask(task)

      const tasks = await workingSpace.discoverPendingTasks()
      expect(tasks.length).toBe(1)

      const parsed = tasks[0]
      expect(parsed.id).toBe('task-parse-test')
      expect(parsed.title).toBe('Parse Test Task')
      expect(parsed.type).toBe('bugfix')
      expect(parsed.priority).toBe(Priority.CRITICAL)
      expect(parsed.estimatedTime).toBe(30)
      expect(parsed.status).toBe('pending')
      expect(parsed.workflow).toBe('fix')
      expect(parsed.description).toContain('detailed description')
      expect(parsed.dependencies).toEqual(['task-1', 'task-2'])
      expect(parsed.files).toContain('src/file1.ts')
      expect(parsed.files).toContain('src/file2.ts')
    })

    it('rejects unsupported workflow names in pending tasks', async () => {
      await fs.writeFile(path.join(testDir, 'tasks/pending/task.md'), '# Task: Example\n## Workflow\nunknown')
      await expect(workingSpace.discoverPendingTasks()).rejects.toThrow('Invalid option')
    })

    it('should ignore non-markdown files', async () => {
      const pendingDir = path.join(testDir, 'tasks', 'pending')
      await fs.writeFile(path.join(pendingDir, 'not-a-task.txt'), 'test')

      const tasks = await workingSpace.discoverPendingTasks()
      expect(tasks).toEqual([])
    })
  })

  describe('documentCompletedTask', () => {
    it('should move task from pending to completed', async () => {
      const task = createTask({ id: 'task-4', type: 'feature', title: 'Complete me' })

      await workingSpace.createPendingTask(task)
      await workingSpace.documentCompletedTask(task, 'Task completed successfully')

      const pendingDir = path.join(testDir, 'tasks', 'pending')
      const completedDir = path.join(testDir, 'tasks', 'completed')

      const pendingFiles = await fs.readdir(pendingDir)
      const completedFiles = await fs.readdir(completedDir)

      expect(pendingFiles.length).toBe(0)
      expect(completedFiles.length).toBe(1)
    })

    it('keeps the pending task when the completed file cannot be published', async () => {
      const task = createTask()
      await workingSpace.createPendingTask(task)
      const pendingDir = path.join(testDir, 'tasks', 'pending')
      const [name] = await fs.readdir(pendingDir)
      const completedDir = path.join(testDir, 'tasks', 'completed')
      await fs.mkdir(path.join(completedDir, name))
      await expect(workingSpace.documentCompletedTask(task, 'Done')).rejects.toThrow()
      expect(await fs.readdir(pendingDir)).toEqual([name])
      expect(await fs.readdir(completedDir)).toEqual([name])
    })

    it('should update task status in completed file', async () => {
      const task = createTask({ id: 'task-5', title: 'Status test', priority: Priority.HIGH, workflow: 'fix' })

      await workingSpace.createPendingTask(task)
      await workingSpace.documentCompletedTask(task, 'Fixed the bug')

      const completedDir = path.join(testDir, 'tasks', 'completed')
      const files = await fs.readdir(completedDir)
      const content = await fs.readFile(path.join(completedDir, files[0]), 'utf-8')

      expect(content).toContain('**Status:** completed')
      expect(content).toContain('## Result')
      expect(content).toContain('Fixed the bug')
    })
  })

  it('counts plan and task documents, ignoring unrelated files and directories', async () => {
    expect(await workingSpace.getStats()).toEqual({ planCount: 0, pendingTaskCount: 0, completedTaskCount: 0 })
    const first = createTask()
    const second = createTask()
    await workingSpace.savePlan(createPlan('Check fixtures', [first, second], logger))
    await workingSpace.createPendingTask(first)
    await workingSpace.createPendingTask(second)
    await workingSpace.documentCompletedTask(first, 'Done')
    await fs.writeFile(path.join(testDir, 'plans', 'notes.txt'), 'Notes')
    await fs.mkdir(path.join(testDir, 'plans', 'archive.md'))
    expect(await workingSpace.getStats()).toEqual({ planCount: 1, pendingTaskCount: 1, completedTaskCount: 1 })
  })

  describe('cleanupOldCompletedTasks', () => {
    it('keeps the newest task without counting or deleting unrelated entries', async () => {
      const dir = path.join(testDir, 'tasks', 'completed')
      const notes = path.join(dir, 'notes.txt')
      await fs.writeFile(notes, 'retain')
      await fs.utimes(notes, 1, 1)
      await fs.writeFile(path.join(dir, 'notes.md'), 'Also retain')
      for (const id of ['older', 'newer']) {
        await workingSpace.documentCompletedTask(createTask({ id, title: 'Test' }), 'Done')
      }
      await fs.utimes(path.join(dir, 'older-test.md'), 2, 2)
      await workingSpace.cleanupOldCompletedTasks(1)
      expect((await fs.readdir(dir)).sort()).toEqual(['newer-test.md', 'notes.md', 'notes.txt'])
    })

    it('rejects invalid retention counts without removing documents', async () => {
      await workingSpace.documentCompletedTask(createTask(), 'Done')
      await expect(workingSpace.cleanupOldCompletedTasks(Number.NaN)).rejects.toThrow('count')
      expect((await workingSpace.getStats()).completedTaskCount).toBe(1)
    })
  })

  describe('exists', () => {
    it('should return true for existing working directory', async () => {
      const exists = await workingSpace.exists()
      expect(exists).toBe(true)
    })

    it('should return false for non-existing directory', async () => {
      const newSpace = new WorkingSpace('/non/existent/path', logger)
      const exists = await newSpace.exists()
      expect(exists).toBe(false)
    })
  })

  describe('getWorkingDir', () => {
    it('should return working directory path', () => {
      const dir = workingSpace.getWorkingDir()
      expect(dir).toBe(testDir)
    })
  })
})
