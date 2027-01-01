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

    this.#logger.info(`\n🤖 Approval Required: ${task.title}`)
    this.#logger.info(`📝 Description: ${task.description}`)
    this.#logger.info(`🏷️  Type: ${task.type}`)
    this.#logger.info(`⚖️  Complexity: ${task.complexity}`)
    this.#logger.info(`📊 Priority: ${Priority[task.priority]} (${task.priority})`)
    this.#logger.info(`⏱️  Estimated Time: ${task.estimatedTime} min`)
    if (task.files.length > 0) {
      this.#logger.info(`📁 Files: ${task.files.join(', ')}`)
    }

    const approved = await confirm('Approve this task? (yes/no): ')
    if (approved) return { approved: true }
    return { approved: false, reason: approved === undefined ? 'No response' : 'Rejected by user' }
  }

  async requestPlanApproval(plan: Plan): Promise<ApprovalDecision> {
    const tasks = plan.phases.flat()
    if (!tasks.some((task) => this.requiresApproval(task))) return { approved: true }
    if (!process.stdin.isTTY) {
      this.#logger.warn(`⚠️  Not running in an interactive terminal - auto-rejecting plan: ${plan.goal}`)
      return { approved: false, reason: 'Non-interactive environment (no TTY)' }
    }

    this.#logger.info('\n📋 Plan Approval Required')

    this.#logger.info(`\n🎯 Goal: ${plan.goal}`)

    this.#logger.info(`\n📝 Tasks: ${tasks.length}`)
    for (const [i, phase] of plan.phases.entries()) {
      this.#logger.info(`\n   Phase ${i + 1}/${plan.phases.length}`)
      for (const task of phase) {
        this.#logger.info(`   • [${Priority[task.priority]}] ${task.title}`)
        this.#logger.info(`     ${task.description}`)
      }
    }

    const timeInMinutes = Math.round(plan.estimatedTime)
    this.#logger.info(`\n⏱️  Estimated Time: ${timeInMinutes} min`)

    if (plan.risks.length > 0) {
      this.#logger.info(`\n⚠️  Risks:`)
      for (const risk of plan.risks) {
        this.#logger.info(`   - ${risk}`)
      }
    }

    const approved = await confirm('Do you want to proceed with this plan? (yes/no): ')
    if (approved) return { approved: true }
    return { approved: false, reason: approved === undefined ? 'No response' : 'User rejected the plan' }
  }
}
