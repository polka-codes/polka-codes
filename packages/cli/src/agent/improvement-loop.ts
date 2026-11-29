import type { CliToolRegistry } from '../workflow-tools'
import { createPlan } from './planner'
import type { AgentStateManager } from './state-manager'
import { createTaskDiscoveryEngine } from './task-discovery'
import { TaskPrioritizer } from './task-prioritizer'
import { type CliWorkflowContext, type Plan, Priority, type Task, type ToolRegistry } from './types'

export interface ContinuousImprovementLoop {
  start(): Promise<void>
  stop(): void
  isRunning(): boolean
}

export function createContinuousImprovementLoop<TTools extends ToolRegistry = CliToolRegistry>(
  context: CliWorkflowContext<TTools>,
  stateManager: AgentStateManager,
  executeTask: (task: Task) => Promise<boolean>,
): ContinuousImprovementLoop {
  const discovery = createTaskDiscoveryEngine(context)
  const prioritizer = new TaskPrioritizer()
  let running = false
  let iterationCount = 0

  /**
   * Execute a plan phase by phase
   */
  async function executePlan(plan: Plan): Promise<void> {
    context.logger.info(`[Continuous] Executing plan: ${plan.highLevelPlan}`)

    let completedTasks = 0

    // Add all tasks to the queue first
    await stateManager.updateState({
      taskQueue: plan.tasks,
    })

    // Execute each phase
    for (let i = 0; i < plan.executionOrder.length; i++) {
      const phase = plan.executionOrder[i]

      context.logger.info(`[Continuous] Phase ${i + 1}/${plan.executionOrder.length} (${phase.length} task(s))`)

      // Execute tasks in phase (could be parallel in future)
      for (const taskId of phase) {
        if (!running) {
          context.logger.info('[Continuous] Stopping mid-phase')
          return
        }

        const task = plan.tasks.find((t: Task) => t.id === taskId)
        if (!task) {
          context.logger.warn(`[Continuous] Task not found: ${taskId}`)
          continue
        }

        if (await executeTask(task)) {
          prioritizer.recordSuccess(task)
          completedTasks++
        }
      }
    }

    context.logger.info(`[Continuous] Plan execution complete: ${completedTasks}/${plan.tasks.length} task(s) succeeded`)
  }

  /**
   * Single iteration of continuous improvement
   */
  async function iteration(): Promise<void> {
    iterationCount++
    context.logger.info(`[Continuous] Iteration #${iterationCount}`)

    try {
      const tasks = await discovery.discover()

      if (tasks.length === 0) {
        context.logger.info('[Continuous] No tasks discovered')

        discovery.increaseBackoff()
        return
      }

      discovery.resetBackoff()

      context.logger.info(`[Continuous] Discovered ${tasks.length} task(s)`)

      const prioritizedTasks = prioritizer.prioritizeTasks(tasks)

      context.logger.info(`[Continuous] Prioritized ${prioritizedTasks.length} task(s)`)

      const criticalTasks = prioritizedTasks.filter((task) => task.priority === Priority.CRITICAL)
      if (criticalTasks.length > 0) {
        context.logger.info(`[Continuous] Critical tasks: ${criticalTasks.map((task) => task.title).join(', ')}`)
      }

      const plan = createPlan('Continuous improvement', prioritizedTasks, context.logger)

      context.logger.info(`[Continuous] Plan created with ${plan.executionOrder.length} phase(s)`)

      await executePlan(plan)

      context.logger.info(`[Continuous] Iteration #${iterationCount} complete`)
    } catch (error) {
      context.logger.error('[Continuous] Iteration failed', error)
      discovery.increaseBackoff()
    }
  }

  /**
   * Wait between iterations with exponential backoff
   */
  async function waitBetweenIterations(): Promise<void> {
    const seconds = discovery.getBackoffSeconds()

    context.logger.info(`[Continuous] Waiting ${seconds}s before next iteration...`)

    // Wait in 1-second increments to check for interrupts
    for (let i = 0; i < seconds; i++) {
      if (!running) {
        context.logger.info('[Continuous] Wait interrupted')
        return
      }

      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
  }

  return {
    async start(): Promise<void> {
      if (running) {
        throw new Error('Loop already running')
      }

      running = true
      iterationCount = 0

      context.logger.info('[Continuous] Starting continuous improvement loop...')
      context.logger.info('[Continuous] Press Ctrl+C to stop')

      while (running) {
        await iteration()
        if (!running) break
        await waitBetweenIterations()
      }

      context.logger.info('[Continuous] Loop stopped')
    },

    stop(): void {
      context.logger.info('[Continuous] Stopping loop...')
      running = false
    },

    isRunning(): boolean {
      return running
    },
  }
}
