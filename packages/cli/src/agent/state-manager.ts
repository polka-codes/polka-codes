import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { FileLock } from '@polka-codes/cli-shared'
import { z } from 'zod'
import { WORKFLOW_MAPPING } from './constants'
import { createEmptyMetrics } from './metrics'
import type { AgentConfig, AgentState, ExecutionRecord, TaskType } from './types'

const historySchema = z.array(
  z.looseObject({
    taskId: z.string(),
    taskType: z.custom<TaskType>((value) => typeof value === 'string' && Object.hasOwn(WORKFLOW_MAPPING, value)),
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
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
    throw error
  }
}

async function writeJson(file: string, data: unknown): Promise<void> {
  const temporary = `${file}.tmp`
  await fs.writeFile(temporary, JSON.stringify(data, null, 2))
  await fs.rename(temporary, file)
}

/**
 * Manages agent state persistence with immutable updates
 */
export class AgentStateManager {
  #state: AgentState | null = null
  readonly #stateDir: string
  readonly #sessionId: string

  constructor(stateDir: string, sessionId: string) {
    this.#sessionId = sessionId
    this.#stateDir = stateDir
  }

  /**
   * Initialize a new agent state
   */
  async initialize(config: AgentConfig): Promise<AgentState> {
    const metrics = {
      ...createEmptyMetrics(),
      resources: {
        peakMemoryMB: 0,
        averageCpuPercent: 0,
        totalApiCalls: 0,
        totalTokensUsed: 0,
      },
    }
    this.#state = {
      sessionId: this.#sessionId,
      currentMode: 'idle',
      config,
      taskQueue: [],
      completedTasks: [],
      failedTasks: [],
      blockedTasks: [],
      executionHistory: [],
      metrics,
      timestamps: {
        startTime: Date.now(),
        lastActivity: Date.now(),
        lastSaveTime: 0,
        lastMetricsUpdate: 0,
        modeTransitions: [],
      },
      session: {
        id: this.#sessionId,
        iterationCount: 0,
        parentPid: process.ppid,
        pid: process.pid,
      },
    }

    await this.#saveState()
    return this.#state
  }

  /**
   * Get current state (readonly)
   */
  getState(): AgentState | null {
    return this.#state
  }

  /**
   * Update state with immutable merge
   */
  async updateState(updates: Partial<AgentState>): Promise<void> {
    if (!this.#state) {
      throw new Error('No state loaded. Call initialize() first.')
    }

    // Create new state with updates (immutable)
    this.#state = {
      ...this.#state,
      ...updates,
      timestamps: {
        ...this.#state.timestamps,
        lastActivity: Date.now(),
      },
    }

    // Automatically persist
    await this.#saveState()
  }

  async setTaskStatus(taskId: string, status: 'in-progress' | 'completed' | 'failed' | 'blocked'): Promise<void> {
    const state = this.#state
    if (!state) throw new Error('No state loaded')

    const queued = state.taskQueue.find((task) => task.id === taskId)
    if (!queued) throw new Error(`Task ${taskId} not found in queue`)

    const task = { ...queued, status }
    if (status === 'in-progress') {
      await this.updateState({ taskQueue: state.taskQueue.map((entry) => (entry.id === taskId ? task : entry)) })
    } else {
      const destination = `${status}Tasks` as const
      await this.updateState({
        taskQueue: state.taskQueue.filter((entry) => entry.id !== taskId),
        [destination]: [...state[destination], task],
      })
    }
  }

  /**
   * Save state to disk
   */
  async #saveState(): Promise<void> {
    if (!this.#state) {
      throw new Error('No state to save')
    }

    this.#state.timestamps.lastSaveTime = Date.now()

    await fs.mkdir(this.#stateDir, { recursive: true })
    await writeJson(path.join(this.#stateDir, 'agent-state.json'), this.#state)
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
