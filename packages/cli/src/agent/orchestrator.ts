import * as path from 'node:path'
import type { FileLock } from '@polka-codes/cli-shared'
import type { Logger } from '@polka-codes/core'
import { TaskExecutor } from './executor'
import { GoalDecomposer } from './goal-decomposer'
import { createContinuousImprovementLoop } from './improvement-loop'
import { createPlan } from './planner'
import { ApprovalManager } from './safety/approval'
import { checkTasks } from './safety/checks'
import { InterruptHandler } from './safety/interrupt'
import { acquireSession } from './session'
import { AgentStateManager } from './state-manager'
import type { AgentConfig, AgentState, CliWorkflowContext, Plan, Task } from './types'
import { WorkingSpace } from './working-space'

/**
 * Main autonomous agent orchestrator
 *
 * Coordinates all agent components to:
 * - Accept high-level goals
 * - Decompose into executable tasks
 * - Execute tasks safely with approvals
 * - Manage state
 * - Handle continuous improvement mode
 * - Manage working directory for plans and tasks
 *
 * Two modes:
 * - Goal-directed: User provides a goal to achieve
 * - Continuous: Auto-discovers and fixes issues
 *
 * Optional working directory mode:
 * - Uses a user-specified directory for plans and task documentation
 * - Documents completed tasks in working directory
 */
export class AutonomousAgent {
  #stateManager: AgentStateManager
  #logger: Logger
  #approvalManager: ApprovalManager
  #session?: { lock: FileLock; interrupts: InterruptHandler }
  #goalDecomposer: GoalDecomposer
  #taskExecutor: TaskExecutor
  #improvementLoop?: ReturnType<typeof createContinuousImprovementLoop>
  #workingSpace?: WorkingSpace

  #config: AgentConfig
  #context: CliWorkflowContext

  constructor(config: AgentConfig, context: CliWorkflowContext) {
    this.#config = config
    this.#context = context

    // Determine state directory
    const stateDir = path.resolve(context.workingDir, config.stateDir || '.polka/agent-state')

    // Initialize all components with correct constructor arguments
    this.#stateManager = new AgentStateManager(stateDir, context.sessionId)
    this.#logger = context.logger
    this.#approvalManager = new ApprovalManager(this.#logger, config)
    this.#goalDecomposer = new GoalDecomposer(context)
    this.#taskExecutor = new TaskExecutor(context)

    // Initialize working space if configured
    if (config.workingDir) {
      this.#workingSpace = new WorkingSpace(path.resolve(context.workingDir, config.workingDir), context.logger)
    }
  }

  /**
   * Initialize agent state and acquire its session
   */
  async initialize(): Promise<void> {
    if (this.#session) {
      throw new Error('Agent already initialized')
    }

    this.#logger.info('='.repeat(60))
    this.#logger.info('🤖 Polka Codes Autonomous Agent')
    this.#logger.info('='.repeat(60))
    this.#logger.info('')

    this.#logger.info(`[Init] Acquiring session: ${this.#context.sessionId}`)
    const lock = await acquireSession(this.#context.sessionId)
    this.#session = {
      lock,
      interrupts: new InterruptHandler(this.#logger, { stop: () => this.stop(), cleanup: () => this.#releaseSession() }),
    }
    try {
      this.#logger.info('[Init] ✅ Session acquired')

      // 2. Initialize state
      this.#logger.info('[Init] Initializing state...')

      const initialState = await this.#stateManager.initialize(this.#config)

      this.#logger.info(`[Init] ✅ State initialized: ${initialState.currentMode}`)

      // 3. Initialize working space if configured
      if (this.#workingSpace) {
        this.#logger.info('[Init] Initializing working space...')
        await this.#workingSpace.initialize()
        this.#logger.info(`[Init] ✅ Working space ready: ${this.#config.workingDir}`)

        const stats = await this.#workingSpace.getStats()
        this.#logger.info(
          `[Init] Working space stats: ${stats.planCount} plans, ${stats.pendingTaskCount} pending tasks, ${stats.completedTaskCount} completed tasks`,
        )
      }

      // 4. Log configuration
      this.#logger.info('[Init] Configuration:')
      this.#logger.info(`  - Strategy: ${this.#config.strategy}`)
      this.#logger.info(`  - Approval level: ${this.#config.approval.level}`)
      if (this.#config.workingDir) {
        this.#logger.info(`  - Working directory: ${this.#config.workingDir}`)
      }
      this.#logger.info('')

      this.#logger.info('✅ Agent initialized successfully')
      this.#logger.info('')
    } catch (error) {
      this.#logger.error('[Init] Initialization failed', error)

      // Cleanup on failure
      await this.cleanup()

      throw error
    }
  }

  get #stopped(): boolean {
    return this.#stateManager.getState()?.currentMode === 'stopped'
  }

  #activeState(): AgentState {
    const state = this.#stateManager.getState()
    if (!this.#session || !state) throw new Error('Agent not initialized')
    return state
  }

  /**
   * Set goal for goal-directed mode
   */
  async setGoal(goal: string): Promise<void> {
    const state = this.#activeState()

    if (state.currentMode !== 'idle') {
      throw new Error(`Cannot set goal while agent is ${state.currentMode}`)
    }

    this.#logger.info(`[Goal] Setting goal: ${goal}`)

    await this.#stateManager.updateState({
      currentGoal: goal,
      currentMode: 'planning',
    })

    this.#logger.info('[Goal] ✅ Goal set')
  }

  /**
   * Run agent (goal-directed mode)
   */
  async run(): Promise<void> {
    const state = this.#activeState()

    if (this.#stopped) return
    if (!state.currentGoal) {
      throw new Error('No goal set')
    }

    this.#logger.info('')
    this.#logger.info('🚀 Starting execution...')
    this.#logger.info('')

    try {
      // 1. Goal decomposition
      this.#logger.info('[Run] Phase 1: Decomposing goal...')

      const decomposition = await this.#goalDecomposer.decompose(state.currentGoal)
      if (this.#stopped) return

      this.#logger.info(`[Run] ✅ Generated ${decomposition.tasks.length} task(s)`)

      // Log the high-level plan
      if (decomposition.highLevelPlan) {
        this.#logger.info('[Run] High-level plan:')
        this.#logger.info(decomposition.highLevelPlan)
      }

      // 2. Safety check
      this.#logger.info('[Run] Phase 2: Checking safety...')

      const safetyResult = await checkTasks(decomposition.tasks, this.#context.tools.executeCommand)
      if (this.#stopped) return
      for (const warning of safetyResult.warnings) this.#logger.debug('[Run]', warning.message)

      if (!safetyResult.safe) {
        const violations = safetyResult.failed.map((f) => f.message).join(', ')
        throw new Error(`Safety violation: ${violations}`)
      }

      this.#logger.info('[Run] ✅ Safety checks passed')

      // 3. Create plan
      this.#logger.info('[Run] Phase 3: Creating execution plan...')

      const plan = createPlan(state.currentGoal, decomposition.tasks, this.#logger)

      this.#logger.info(`[Run] ✅ Plan created: ${plan.executionOrder.length} phase(s)`)
      this.#logger.info(`[Run] Estimated time: ${plan.estimatedTime}min`)

      if (plan.risks.length > 0) {
        this.#logger.warn(`[Run] ⚠️  Risks identified:`)
        for (const risk of plan.risks) {
          this.#logger.warn(`  - ${risk}`)
        }
      }

      // 4. Request approval
      this.#logger.info('[Run] Phase 4: Requesting approval...')

      const decision = await this.#approvalManager.requestPlanApproval(plan)
      if (this.#stopped) return

      if (!decision.approved) {
        this.#logger.info(`[Run] ❌ Plan not approved: ${decision.reason || 'No reason provided'}`)
        await this.#stateManager.updateState({ currentMode: 'idle' })
        return
      }

      this.#logger.info('[Run] ✅ Plan approved')

      // 5. Save plan to working space if configured
      if (this.#workingSpace) {
        this.#logger.info('[Run] Saving plan to working space...')
        await this.#workingSpace.savePlan(plan)
        if (this.#stopped) return
      }

      // 6. Execute plan
      this.#logger.info('[Run] Phase 6: Executing plan...')
      this.#logger.info('')

      await this.#executePlan(plan)
      if (this.#stopped) return

      // 6. Complete
      this.#logger.info('')
      this.#logger.info('✅ Execution complete')
      this.#logger.info('')

      await this.#stateManager.updateState({ currentMode: 'idle' })
    } catch (error) {
      if (this.#stopped) return
      this.#logger.error('[Run] Execution failed', error)

      await this.#stateManager.updateState({ currentMode: 'error-recovery' })

      throw error
    }
  }

  /**
   * Run in continuous improvement mode
   */
  async runContinuous(): Promise<void> {
    const state = this.#activeState()

    if (state.currentMode !== 'idle') {
      throw new Error(`Cannot start continuous mode while agent is ${state.currentMode}`)
    }

    this.#logger.info('')
    this.#logger.info('🔄 Starting continuous improvement mode...')
    this.#logger.info('')

    await this.#stateManager.updateState({ currentMode: 'executing' })
    if (this.#stopped) return

    this.#improvementLoop = createContinuousImprovementLoop(
      this.#context,
      this.#stateManager,
      (task) => this.#executeTask(task),
      this.#config.continuousImprovement,
    )

    try {
      await this.#improvementLoop.start()
    } finally {
      if (!this.#stopped) await this.#stateManager.updateState({ currentMode: 'idle' })
    }
  }

  /**
   * Stop agent
   */
  async stop(): Promise<void> {
    this.#logger.info('[Stop] Stopping agent...')

    this.#improvementLoop?.stop()
    this.#taskExecutor.cancelAll()
    await this.#stateManager.stop()

    this.#logger.info('[Stop] ✅ Agent stopped')
  }

  // The command's finally block must join an interrupt already saving its final snapshot.
  cleanup(): Promise<void> {
    return this.#session?.interrupts.shutdown ?? this.#releaseSession()
  }

  async #releaseSession(): Promise<void> {
    const session = this.#session
    if (!session) return
    this.#session = undefined
    session.interrupts.dispose()
    this.#logger.info('[Cleanup] Cleaning up...')
    try {
      await session.lock.release()
      const state = this.#stateManager.getState()
      if (state) this.#logger.info('[Cleanup] Metrics:', JSON.stringify(state.metrics, null, 2))
      this.#logger.info('[Cleanup] ✅ Cleanup complete')
    } catch (error) {
      this.#logger.error('[Cleanup] Cleanup failed', error)
    }
  }

  /**
   * Execute a plan phase by phase
   */
  async #executePlan(plan: Plan): Promise<void> {
    await this.#stateManager.updateState({ currentMode: 'executing', taskQueue: plan.tasks })
    if (this.#stopped) return
    const tasks = new Map(plan.tasks.map((task) => [task.id, task]))
    let completedTasks = 0
    for (const [i, phase] of plan.executionOrder.entries()) {
      this.#logger.info(`[Run] Phase ${i + 1}/${plan.executionOrder.length} (${phase.length} task(s))`)

      for (const taskId of phase) {
        const task = tasks.get(taskId)
        if (!task) {
          this.#logger.warn(`[Run] Task not found: ${taskId}`)
          continue
        }

        const success = await this.#executeTask(task)
        if (this.#stopped) return
        if (!success) {
          throw new Error(`Task "${task.title}" failed, stopping execution to prevent cascading errors`)
        }
        completedTasks++
      }
    }

    this.#logger.info(`[Run] Execution summary: ${completedTasks} succeeded, 0 failed`)
  }

  /**
   * Execute a single task
   */
  async #executeTask(task: Task): Promise<boolean> {
    this.#logger.info(`[Run] → ${task.title}`)

    try {
      const decision = await this.#approvalManager.requestApproval(task)
      if (this.#stopped) return false
      if (!decision.approved) {
        this.#logger.info(`[Run] ⏭️  Task skipped (not approved): ${decision.reason || 'No reason provided'}`)
        await this.#stateManager.setTaskStatus(task.id, 'blocked')
        return false
      }

      const taskStartTime = Date.now()
      await this.#stateManager.setTaskStatus(task.id, 'in-progress', taskStartTime)
      if (this.#stopped) return false
      const result = await this.#taskExecutor.execute(task)
      if (this.#stopped) return false
      const timestamp = Date.now()
      const duration = timestamp - taskStartTime

      if (!result.success) throw new Error(`Task failed: ${result.error}`, { cause: result.error })

      await this.#workingSpace?.documentCompletedTask(task, result.output)
      if (this.#stopped) return false
      await this.#stateManager.setTaskStatus(task.id, 'completed', timestamp)
      this.#logger.info('[Run] ✅ Task completed')

      await this.#stateManager
        .appendHistory({
          taskId: task.id,
          taskType: task.type,
          success: true,
          duration,
          estimatedTime: task.estimatedTime,
          actualTime: duration / 60_000,
          timestamp,
        })
        .catch((error) => this.#logger.warn('Task completed, but its history record could not be saved.', error))
      return true
    } catch (error) {
      if (this.#stopped) return false
      this.#logger.error('[Run]', error)

      // Move task from queue to failed
      if (this.#stateManager.getState()?.taskQueue.some((queued) => queued.id === task.id)) {
        await this.#stateManager.setTaskStatus(task.id, 'failed')
      }

      return false
    }
  }

  /**
   * Get current state
   */
  getState(): AgentState | null {
    return this.#stateManager.getState()
  }
}
