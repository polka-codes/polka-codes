import { createInterface } from 'node:readline'
import type { Logger } from '@polka-codes/core'
import { type AgentConfig, type ApprovalDecision, type Plan, Priority, type Task } from '../types'

type ApprovalConfig = Pick<AgentConfig, 'approval' | 'destructiveOperations'>

async function confirm(query: string): Promise<boolean | undefined> {
  using rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await new Promise<string>((resolve) => {
    rl.once('close', () => resolve(''))
    rl.question(query, resolve)
  })
  const normalized = answer.trim().toLowerCase()
  if (!normalized) return undefined
  return normalized === 'yes' || normalized === 'y'
}

export class ApprovalManager {
  readonly #logger: Logger
  readonly #config: ApprovalConfig

  constructor(logger: Logger, config: ApprovalConfig) {
    this.#logger = logger
    this.#config = config
  }

  requiresApproval(task: Task): boolean {
    const { level, autoApproveSafeTasks, maxAutoApprovalCost } = this.#config.approval
    if (level === 'none') return false
    if (level === 'all' || (level === 'commits' && task.type === 'commit')) return true
    if (this.#config.destructiveOperations.includes(task.type) || task.files.length > 10) return true
    if (/delete|remove|force|reset|drop/i.test(task.description)) return true
    const safe = autoApproveSafeTasks && task.estimatedTime <= maxAutoApprovalCost && task.priority === Priority.TRIVIAL
    return !safe
  }

  async requestApproval(task: Task): Promise<ApprovalDecision> {
    if (!this.requiresApproval(task)) return { approved: true }

    if (!process.stdin.isTTY) {
      this.#logger.warn(`⚠️  Not running in an interactive terminal - auto-rejecting task: ${task.title}`)
      return { approved: false, reason: 'Non-interactive environment (no TTY)' }
    }

    this.#logger.info(`\n${'═'.repeat(60)}`)
    this.#logger.info(`🤖 Approval Required: ${task.title}`)
    this.#logger.info('═'.repeat(60))
    this.#logger.info(`📝 Description: ${task.description}`)
    this.#logger.info(`🏷️  Type: ${task.type}`)
    this.#logger.info(`⚖️  Complexity: ${task.complexity}`)
    this.#logger.info(`📊 Priority: ${Priority[task.priority]} (${task.priority})`)
    this.#logger.info(`⏱️  Estimated Time: ${task.estimatedTime} minutes`)
    if (task.files.length > 0) {
      this.#logger.info(`📁 Files: ${task.files.join(', ')}`)
    }
    this.#logger.info('═'.repeat(60))

    const approved = await confirm('Approve this task? (yes/no): ')
    if (approved) return { approved: true }
    return { approved: false, reason: approved === undefined ? 'No response' : 'Rejected by user' }
  }

  async requestPlanApproval(plan: Plan): Promise<ApprovalDecision> {
    if (!plan.tasks.some((task) => this.requiresApproval(task))) return { approved: true }
    if (!process.stdin.isTTY) {
      this.#logger.warn(`⚠️  Not running in an interactive terminal - auto-rejecting plan: ${plan.goal}`)
      return { approved: false, reason: 'Non-interactive environment (no TTY)' }
    }

    this.#logger.info(`\n${'═'.repeat(60)}`)
    this.#logger.info(`📋 Plan Approval Required`)
    this.#logger.info('═'.repeat(60))

    this.#logger.info(`\n🎯 Goal: ${plan.goal}`)

    this.#logger.info(`\n📝 Tasks: ${plan.tasks.length} tasks in ${plan.executionOrder.length} phase(s)`)
    for (const [i, phase] of plan.executionOrder.entries()) {
      this.#logger.info(`   Phase ${i + 1}: ${phase.length} task(s)`)
    }

    this.#logger.info(`\n📋 Task List:`)
    for (const [i, task] of plan.tasks.entries()) {
      const priorityLabel = Priority[task.priority] || task.priority
      this.#logger.info(`   ${i + 1}. [${priorityLabel}] ${task.title}`)
      this.#logger.info(`      ${task.description}`)
    }

    const timeInMinutes = Math.round(plan.estimatedTime)
    this.#logger.info(`\n⏱️  Estimated Time: ${timeInMinutes} minutes`)

    if (plan.risks.length > 0) {
      this.#logger.info(`\n⚠️  Risks:`)
      for (const risk of plan.risks) {
        this.#logger.info(`   - ${risk}`)
      }
    }

    this.#logger.info(`\n${'═'.repeat(60)}`)

    if (await confirm('Do you want to proceed with this plan? (yes/no): ')) {
      this.#logger.info('✅ Plan approved - proceeding with execution\n')
      return { approved: true }
    }
    this.#logger.info('❌ Plan rejected - stopping execution\n')
    return { approved: false, reason: 'User rejected the plan' }
  }
}
