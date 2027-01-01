import { setTimeout } from 'node:timers/promises'
import type { CliToolRegistry } from '../workflow-tools'
import { type AgentConfig, DEFAULT_AGENT_CONFIG } from './config'
import { createPlan } from './planner'
import type { AgentStateManager } from './state-manager'
import { createTaskDiscoveryEngine } from './task-discovery'
import { TaskPrioritizer } from './task-prioritizer'
import type { CliWorkflowContext, Plan, Task, ToolRegistry } from './types'

export interface ContinuousImprovementLoop {
  start(): Promise<void>
  stop(): void
  isRunning(): boolean
}

async function wait(delay: number, signal: AbortSignal): Promise<void> {
  if (delay === 0 || signal.aborted) return
  try {
    await setTimeout(delay, undefined, { signal })
  } catch (error) {
    if (!(signal.aborted && error instanceof Error && error.name === 'AbortError')) throw error
  }
}

export function createContinuousImprovementLoop<TTools extends ToolRegistry = CliToolRegistry>(
  context: CliWorkflowContext<TTools>,
  stateManager: AgentStateManager,
  executeTask: (task: Task) => Promise<boolean>,
  config: AgentConfig['continuousImprovement'] = DEFAULT_AGENT_CONFIG.continuousImprovement,
): ContinuousImprovementLoop {
  const discovery = createTaskDiscoveryEngine(context)
  const prioritizer = new TaskPrioritizer()
  const { logger } = context
  const { maxCycles, sleepTimeBetweenTasks, sleepTimeOnNoTasks } = config
  const maxBackoff = Math.max(sleepTimeOnNoTasks, 900_000)
  let controller: AbortController | undefined

  async function executePlan(plan: Plan, signal: AbortSignal): Promise<void> {
    logger.info(`[Continuous] Executing plan: ${plan.highLevelPlan}`)
    await stateManager.updateState({ taskQueue: plan.tasks })
    const tasks = new Map(plan.tasks.map((task) => [task.id, task]))
    let completedTasks = 0
    let hasExecuted = false

    for (const phase of plan.executionOrder) {
      for (const taskId of phase) {
        const task = tasks.get(taskId)
        if (!task) throw new Error(`Planned task is missing: ${taskId}`)
        if (hasExecuted) await wait(sleepTimeBetweenTasks, signal)
        if (signal.aborted) return
        hasExecuted = true
        const success = await executeTask(task)
        if (signal.aborted) return
        if (success) {
          prioritizer.recordSuccess(task)
          completedTasks++
        }
      }
    }

    logger.info(`[Continuous] Plan execution complete: ${completedTasks}/${plan.tasks.length} task(s) succeeded`)
  }

  async function runCycle(signal: AbortSignal): Promise<boolean> {
    try {
      const tasks = await discovery.discover()
      if (signal.aborted) return false
      if (tasks.length === 0) {
        logger.info('[Continuous] No tasks discovered')
        return false
      }

      const plan = createPlan('Continuous improvement', prioritizer.prioritizeTasks(tasks), logger)
      await executePlan(plan, signal)
      return true
    } catch (error) {
      logger.error('[Continuous] Iteration failed', error)
      return false
    }
  }

  return {
    async start(): Promise<void> {
      if (controller) throw new Error('Loop already running')

      controller = new AbortController()
      const { signal } = controller
      let idleDelay = sleepTimeOnNoTasks
      try {
        logger.info('[Continuous] Starting continuous improvement. Press Ctrl+C to stop.')
        for (let cycle = 1; !signal.aborted; cycle++) {
          logger.info(`[Continuous] Iteration #${cycle}`)
          const foundTasks = await runCycle(signal)
          if (signal.aborted || cycle === maxCycles) break

          const delay = foundTasks ? sleepTimeBetweenTasks : idleDelay
          idleDelay = foundTasks ? sleepTimeOnNoTasks : Math.min(idleDelay * 2, maxBackoff)
          if (delay > 0) logger.info(`[Continuous] Waiting ${delay / 1000}s before next iteration...`)
          await wait(delay, signal)
        }
      } finally {
        controller = undefined
        logger.info('[Continuous] Loop stopped')
      }
    },

    stop(): void {
      controller?.abort()
    },

    isRunning(): boolean {
      return controller !== undefined
    },
  }
}
