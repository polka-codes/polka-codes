import type { AgentState, Task } from './types'

export type AgentMetrics = ReturnType<typeof createEmptyMetrics>

export function createEmptyMetrics() {
  return {
    tasksCompleted: 0,
    tasksFailed: 0,
    totalTasks: 0,
    totalExecutionTime: 0,
    averageTaskTime: 0,
    successRate: 0,
    resources: {
      peakMemoryMB: 0,
      averageCpuPercent: 0,
      totalApiCalls: 0,
      totalTokensUsed: 0,
    },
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

function addDuration(total: number, task: Task) {
  if (task.startedAt === undefined || task.completedAt === undefined) return total
  return total + (task.completedAt - task.startedAt)
}

export function summarizeTasks(state: AgentState, now: number): AgentMetrics {
  const { completedTasks, failedTasks, taskQueue } = state
  const finished = completedTasks.length + failedTasks.length
  const elapsed = completedTasks.reduce(addDuration, 0) + failedTasks.reduce(addDuration, 0)
  return {
    ...state.metrics,
    tasksCompleted: completedTasks.length,
    tasksFailed: failedTasks.length,
    totalTasks: finished + state.cancelledTasks.length + taskQueue.filter((task) => task.status === 'in-progress').length,
    totalExecutionTime: now - state.timestamps.startTime,
    averageTaskTime: finished ? elapsed / 60_000 / finished : 0,
    successRate: finished ? (completedTasks.length / finished) * 100 : 0,
  }
}
