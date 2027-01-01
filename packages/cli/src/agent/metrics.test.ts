import { expect, spyOn, test } from 'bun:test'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveAgentConfig } from './config'
import { AgentStateManager } from './state-manager'
import { createTask } from './test-fixtures'

test('saved metrics count attempted tasks and average only finished durations in minutes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-metrics-'))
  let now = 0
  const clock = spyOn(Date, 'now').mockImplementation(() => now)
  try {
    const manager = new AgentStateManager(directory, 'test')
    await manager.initialize(resolveAgentConfig({}))
    await manager.updateState({ taskQueue: ['a', 'b', 'c'].map((id) => createTask({ id })) })
    await manager.setTaskStatus('a', 'in-progress')
    now += 60000
    await manager.setTaskStatus('a', 'completed')
    const snapshot = manager.getState()?.metrics
    await manager.setTaskStatus('b', 'in-progress')
    expect(manager.getState()?.metrics).toMatchObject({
      totalTasks: 2,
      tasksCompleted: 1,
      tasksFailed: 0,
      successRate: 100,
      averageTaskTime: 1,
    })
    now += 180000
    await manager.setTaskStatus('b', 'failed')
    await manager.setTaskStatus('c', 'blocked')
    const saved = await Bun.file(join(directory, 'agent-state.json')).json()
    expect(saved.metrics).toEqual(manager.getState()?.metrics)
    expect(saved.metrics).toMatchObject({
      totalTasks: 2,
      tasksCompleted: 1,
      tasksFailed: 1,
      successRate: 50,
      averageTaskTime: 2,
      totalExecutionTime: 240000,
    })
    expect(snapshot?.totalTasks).toBe(1)
  } finally {
    clock.mockRestore()
    await rm(directory, { recursive: true, force: true })
  }
})

test('independent sessions can publish complete state snapshots in the same directory', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-sessions-'))
  try {
    const sessions = ['one', 'two', 'three'].map((id) => new AgentStateManager(directory, id))
    const states = await Promise.all(sessions.map((session) => session.initialize(resolveAgentConfig({}))))
    expect(states).toContainEqual(await Bun.file(join(directory, 'agent-state.json')).json())
    expect(await readdir(directory)).toEqual(['agent-state.json'])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('overlapping updates publish the latest snapshot with all prior changes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-updates-'))
  try {
    const manager = new AgentStateManager(directory, 'test')
    await manager.initialize(resolveAgentConfig({}))
    await Promise.all([
      manager.updateState({ currentGoal: 'Inspect the project' }),
      manager.updateState({ taskQueue: [createTask({ id: 'active' }), createTask({ id: 'pending' })] }),
      manager.setTaskStatus('active', 'in-progress'),
      manager.stop(),
      manager.stop(),
    ])
    const saved = await Bun.file(join(directory, 'agent-state.json')).json()
    expect(saved).toEqual(manager.getState())
    expect(saved).toMatchObject({
      currentMode: 'stopped',
      currentGoal: 'Inspect the project',
      taskQueue: [{ id: 'pending', status: 'pending' }],
      cancelledTasks: [{ id: 'active', status: 'cancelled' }],
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
