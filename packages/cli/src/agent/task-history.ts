import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { FileLock } from '@polka-codes/cli-shared'
import { z } from 'zod'
import { WORKFLOW_MAPPING } from './constants'
import type { ExecutionRecord, TaskType } from './types'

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

/**
 * Tracks task execution history
 */
export class TaskHistory {
  #history: ExecutionRecord[] = []
  #historyFilePath: string

  constructor(stateDir: string) {
    this.#historyFilePath = path.join(stateDir, 'task-history.json')
  }

  /**
   * Add execution record
   */
  async add(record: ExecutionRecord): Promise<void> {
    await this.#withLock(async () => {
      await this.load()
      const records = [...this.#history, record]
      const temporary = `${this.#historyFilePath}.tmp`
      await fs.writeFile(temporary, JSON.stringify(records, null, 2))
      await fs.rename(temporary, this.#historyFilePath)
      this.#history = records
    })
  }

  /**
   * Find records by task type
   */
  findByType(type: TaskType): ExecutionRecord[] {
    return this.#history.filter((r) => r.taskType === type)
  }

  /**
   * Find recent failures
   */
  findFailed(limit: number = 10): ExecutionRecord[] {
    return this.#history
      .filter((r) => !r.success)
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, limit)
  }

  /**
   * Find slow tasks
   */
  findSlow(limit: number = 10): ExecutionRecord[] {
    return [...this.#history].sort((a, b) => b.actualTime - a.actualTime).slice(0, limit)
  }

  /**
   * Get estimation accuracy
   */
  getEstimationAccuracy(): {
    averageError: number
    averageErrorPercentage: number
    totalTasks: number
  } {
    if (this.#history.length === 0) {
      return {
        averageError: 0,
        averageErrorPercentage: 0,
        totalTasks: 0,
      }
    }

    const errors = this.#history.map((r) => Math.abs(r.estimatedTime - r.actualTime))
    const avgError = errors.reduce((sum, e) => sum + e, 0) / errors.length

    const errorPercentages = this.#history
      .map((r) => {
        // Handle division by zero for estimatedTime
        if (r.estimatedTime === 0) {
          // If both are 0, error is 0%. If estimated is 0 but actual > 0, treat as 100% error.
          return r.actualTime === 0 ? 0 : 100
        }
        return Math.abs((r.estimatedTime - r.actualTime) / r.estimatedTime) * 100
      })
      .filter((e) => !Number.isNaN(e))
    const avgErrorPercentage = errorPercentages.reduce((sum, e) => sum + e, 0) / errorPercentages.length

    return {
      averageError: avgError,
      averageErrorPercentage: avgErrorPercentage,
      totalTasks: this.#history.length,
    }
  }

  /**
   * Generate report
   */
  generateReport(): string {
    const total = this.#history.length
    const successful = this.#history.filter((r) => r.success).length
    const failed = total - successful

    const avgTime = total > 0 ? this.#history.reduce((sum, r) => sum + r.actualTime, 0) / total : 0

    const accuracy = this.getEstimationAccuracy()

    return `
Task History Report:
  Total Tasks: ${total}
  Successful: ${successful} (${total > 0 ? ((successful / total) * 100).toFixed(1) : 0}%)
  Failed: ${failed} (${total > 0 ? ((failed / total) * 100).toFixed(1) : 0}%)
  Average Time: ${avgTime.toFixed(1)} minutes
  Time Estimation Error: ${accuracy.averageErrorPercentage.toFixed(1)}%
    `.trim()
  }

  async #withLock(update: () => Promise<void>): Promise<void> {
    await fs.mkdir(path.dirname(this.#historyFilePath), { recursive: true })
    const lock = new FileLock(this.#historyFilePath)
    await lock.acquire()
    try {
      await update()
    } finally {
      await lock.release()
    }
  }

  /**
   * Load history from disk
   */
  async load(): Promise<void> {
    try {
      const content = await fs.readFile(this.#historyFilePath, 'utf-8')
      this.#history = historySchema.parse(JSON.parse(content))
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
      this.#history = []
    }
  }

  /**
   * Clear history
   */
  async clear(): Promise<void> {
    await this.#withLock(async () => {
      await fs.rm(this.#historyFilePath, { force: true })
      this.#history = []
    })
  }
}
