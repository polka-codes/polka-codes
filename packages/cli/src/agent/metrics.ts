import type { AgentMetrics } from './types'

export function createEmptyMetrics(): AgentMetrics {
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
  }
}

export class MetricsCollector {
  readonly #startTime = Date.now()
  #totalTasks = 0
  #completed = 0
  #failed = 0
  #totalTaskTime = 0

  async measureTask(run: () => Promise<boolean>): Promise<boolean> {
    const start = Date.now()
    this.#totalTasks++
    let success = false
    try {
      success = await run()
      return success
    } finally {
      this.#totalTaskTime += Date.now() - start
      if (success) this.#completed++
      else this.#failed++
    }
  }

  getMetrics(): AgentMetrics {
    const finished = this.#completed + this.#failed
    return {
      ...createEmptyMetrics(),
      totalTasks: this.#totalTasks,
      tasksCompleted: this.#completed,
      tasksFailed: this.#failed,
      successRate: finished ? (this.#completed / finished) * 100 : 0,
      averageTaskTime: finished ? this.#totalTaskTime / 60_000 / finished : 0,
      totalExecutionTime: Date.now() - this.#startTime,
    }
  }
}
