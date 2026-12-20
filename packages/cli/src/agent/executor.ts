import { makeStepFn } from '@polka-codes/core'
import type { CliToolRegistry } from '../workflow-tools'
import { TaskExecutionError } from './errors'
import type { CliWorkflowContext, Task, ToolRegistry, WorkflowExecutionResult } from './types'
import { invokeWorkflow } from './workflow-adapter'

/**
 * Executes tasks by invoking appropriate workflows
 *
 * Features:
 * - Timeout protection with AbortController
 * - Proper workflow cancellation on timeout
 * - Manual task cancellation support
 */
export class TaskExecutor<TTools extends ToolRegistry = CliToolRegistry> {
  #abortControllers: Map<string, AbortController> = new Map()
  #context: CliWorkflowContext<TTools>

  constructor(context: CliWorkflowContext<TTools>) {
    this.#context = context
  }

  /**
   * Execute a task with timeout protection
   *
   * Uses AbortController to properly cancel the workflow if timeout occurs
   */
  async execute(task: Task, timeoutMs = 60 * 60 * 1000): Promise<WorkflowExecutionResult> {
    const { logger } = this.#context
    logger.info(`[Executor] Executing task ${task.id}: ${task.title}`)

    try {
      const result = await this.#executeTask(task, timeoutMs)
      if (result.success) logger.info(`[Executor] Task ${task.id} completed`)
      return result
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error))
      if (failure instanceof TaskExecutionError) {
        logger.error(`[Executor] ${failure.message}`)
      } else {
        logger.error(`[Executor] Task ${task.id} failed`, failure)
      }
      return { success: false, error: failure }
    }
  }

  async #executeTask(task: Task, timeoutMs: number): Promise<WorkflowExecutionResult> {
    this.#context.signal?.throwIfAborted()
    if (this.#abortControllers.has(task.id)) throw new TaskExecutionError(task.id, 'Task is already running')
    const controller = new AbortController()
    this.#abortControllers.set(task.id, controller)
    const signal = this.#context.signal ? AbortSignal.any([controller.signal, this.#context.signal]) : controller.signal
    const cancelled = Promise.withResolvers<never>()
    const onAbort = () => cancelled.reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => controller.abort(new TaskExecutionError(task.id, `Task timed out after ${timeoutMs}ms`)), timeoutMs)
    try {
      const result = await Promise.race([
        invokeWorkflow(task.workflow, task.workflowInput, { ...this.#context, step: makeStepFn() }, signal),
        cancelled.promise,
      ])
      signal.throwIfAborted()
      return result
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      this.#abortControllers.delete(task.id)
    }
  }

  cancel(taskId: string): boolean {
    const controller = this.#abortControllers.get(taskId)
    if (!controller || controller.signal.aborted) return false
    controller.abort(new TaskExecutionError(taskId, 'Task cancelled manually'))
    this.#context.logger.info(`[Executor] Task ${taskId} cancelled`)
    return true
  }

  cancelAll(): void {
    for (const taskId of this.#abortControllers.keys()) this.cancel(taskId)
  }

  /**
   * Check if a task is currently running
   */
  isRunning(taskId: string): boolean {
    return this.#abortControllers.get(taskId)?.signal.aborted === false
  }

  /**
   * Get number of currently running tasks
   */
  getRunningCount(): number {
    return [...this.#abortControllers.values()].filter((controller) => !controller.signal.aborted).length
  }
}
