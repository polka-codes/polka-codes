import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import type { AgentConfig, AgentState } from './types'

/**
 * Manages agent state persistence with immutable updates
 */
export class AgentStateManager {
  #state: AgentState | null = null
  #stateFilePath: string
  readonly #sessionId: string

  constructor(stateDir: string, sessionId: string) {
    this.#sessionId = sessionId
    this.#stateFilePath = path.join(stateDir, 'agent-state.json')
  }

  /**
   * Initialize a new agent state
   */
  async initialize(config: AgentConfig): Promise<AgentState> {
    this.#state = {
      sessionId: this.#sessionId,
      currentMode: 'idle',
      config,
      taskQueue: [],
      completedTasks: [],
      failedTasks: [],
      blockedTasks: [],
      executionHistory: [],
      metrics: this.#emptyMetrics(),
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

    // Ensure directory exists
    await fs.mkdir(path.dirname(this.#stateFilePath), { recursive: true })

    // Write state atomically
    const tempPath = `${this.#stateFilePath}.tmp`
    await fs.writeFile(tempPath, JSON.stringify(this.#state, null, 2))
    await fs.rename(tempPath, this.#stateFilePath)
  }

  /**
   * Create empty metrics object
   */
  #emptyMetrics() {
    return {
      tasksCompleted: 0,
      tasksFailed: 0,
      totalTasks: 0,
      totalExecutionTime: 0,
      averageTaskTime: 0,
      successRate: 0,
      git: {
        totalCommits: 0,
        totalFilesChanged: 0,
        totalInsertions: 0,
        totalDeletions: 0,
        branchesCreated: 0,
      },
      tests: {
        totalTestsRun: 0,
        testsPassed: 0,
        testsFailed: 0,
        currentCoverage: 0,
        testsAdded: 0,
      },
      improvements: {
        bugsFixed: 0,
        testsAdded: 0,
        refactoringsCompleted: 0,
        documentationAdded: 0,
        qualityImprovements: 0,
      },
      resources: {
        peakMemoryMB: 0,
        averageCpuPercent: 0,
        totalApiCalls: 0,
        totalTokensUsed: 0,
      },
    }
  }
}
