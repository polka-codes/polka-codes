import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { FileLock, hasErrorCode } from '@polka-codes/cli-shared'
import { z } from 'zod'
import { taskTypeSchema } from './constants'
import { createEmptyMetrics, summarizeTasks } from './metrics'
import type { AgentConfig, AgentState, ExecutionRecord } from './types'

const historySchema = z.array(
  z.looseObject({
    taskId: z.string(),
    taskType: taskTypeSchema,
    success: z.boolean(),
    duration: z.number(),
    estimatedTime: z.number(),
    actualTime: z.number(),
    timestamp: z.number(),
    error: z.string().optional(),
  }),
)

async function readHistory(file: string): Promise<ExecutionRecord[]> {
  try {
    return historySchema.parse(JSON.parse(await fs.readFile(file, 'utf8')))
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return []
    throw error
  }
}

async function writeJson(file: string, data: unknown): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    await fs.writeFile(temporary, JSON.stringify(data, null, 2))
    await fs.rename(temporary, file)
  } catch (error) {
    await fs.rm(temporary, { force: true })
    throw error
  }
}

/**
 * Manages agent state persistence with immutable updates
 */
export class AgentStateManager {
  #state: AgentState | null = null
  #pendingSave = Promise.resolve()
  readonly #stateDir: string
  readonly #sessionId: string

  constructor(stateDir: string, sessionId: string) {
    this.#sessionId = sessionId
    this.#stateDir = stateDir
  }

  async initialize(config: AgentConfig): Promise<AgentState> {
    const now = Date.now()
    return this.#saveState({
      sessionId: this.#sessionId,
      currentMode: 'idle',
      config,
      taskQueue: [],
      completedTasks: [],
      failedTasks: [],
      cancelledTasks: [],
      blockedTasks: [],
      metrics: createEmptyMetrics(),
      timestamps: {
        startTime: now,
        lastActivity: now,
        lastSaveTime: now,
        lastMetricsUpdate: now,
        modeTransitions: [],
      },
      session: {
        id: this.#sessionId,
        iterationCount: 0,
        parentPid: process.ppid,
        pid: process.pid,
      },
    })
  }

  getState(): AgentState | null {
    return this.#state
  }

  async updateState(updates: Partial<Omit<AgentState, 'metrics' | 'timestamps'>>): Promise<void> {
    if (!this.#state) throw new Error('No state loaded. Call initialize() first.')

    const now = Date.now()
    const state = { ...this.#state, ...updates }
    await this.#saveState({
      ...state,
      metrics: summarizeTasks(state, now),
      timestamps: { ...state.timestamps, lastActivity: now, lastSaveTime: now, lastMetricsUpdate: now },
    })
  }

  async setTaskStatus(taskId: string, status: 'in-progress' | 'completed' | 'failed' | 'blocked', at = Date.now()): Promise<void> {
    const state = this.#state
    if (!state) throw new Error('No state loaded')

    const queued = state.taskQueue.find((task) => task.id === taskId)
    if (!queued) throw new Error(`Task ${taskId} not found in queue`)

    if (status === 'in-progress') {
      const task = { ...queued, status, startedAt: at }
      await this.updateState({ taskQueue: state.taskQueue.map((entry) => (entry.id === taskId ? task : entry)) })
    } else {
      const task = { ...queued, status, completedAt: at }
      const destination = `${status}Tasks` as const
      await this.updateState({
        taskQueue: state.taskQueue.filter((entry) => entry.id !== taskId),
        [destination]: [...state[destination], task],
      })
    }
  }

  async stop(): Promise<void> {
    const state = this.#state
    if (!state) throw new Error('No state loaded')
    if (state.currentMode === 'stopped') return this.#pendingSave

    const completedAt = Date.now()
    const cancelledTasks = state.taskQueue
      .filter((task) => task.status === 'in-progress')
      .map((task) => ({ ...task, status: 'cancelled' as const, completedAt }))
    await this.updateState({
      currentMode: 'stopped',
      taskQueue: state.taskQueue.filter((task) => task.status !== 'in-progress'),
      cancelledTasks,
    })
  }

  async #saveState(state: AgentState): Promise<AgentState> {
    this.#state = state
    const save = async () => {
      await fs.mkdir(this.#stateDir, { recursive: true })
      await writeJson(path.join(this.#stateDir, 'agent-state.json'), state)
    }
    // Each caller observes its own write failure. Later snapshots can still be saved.
    this.#pendingSave = this.#pendingSave.then(save, save)
    await this.#pendingSave
    return state
  }

  async appendHistory(record: ExecutionRecord): Promise<void> {
    const file = path.join(this.#stateDir, 'task-history.json')
    await fs.mkdir(this.#stateDir, { recursive: true })
    await using lock = new FileLock(file)
    await lock.acquire()
    const history = await readHistory(file)
    history.push(record)
    await writeJson(file, history)
  }
}
