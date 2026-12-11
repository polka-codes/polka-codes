import { randomUUID } from 'node:crypto'
import * as path from 'node:path'
import type { WorkflowFn } from '@polka-codes/core'
import { Command } from 'commander'
import { z } from 'zod'
import { resolveAgentConfig } from '../agent/config'
import { AutonomousAgent } from '../agent/orchestrator'
import type { AgentConfig, CliWorkflowContext } from '../agent/types'
import { runWorkflow } from '../runWorkflow'
import { getBaseWorkflowOptions } from '../utils/command'
import type { CliToolRegistry } from '../workflow-tools'
import type { BaseWorkflowInput } from '../workflows/workflow.utils'

type AgentOptions = Partial<Pick<AgentConfig, 'strategy' | 'preset'>> & { approval?: Pick<AgentConfig['approval'], 'level'> }

export const autonomousAgentWorkflow: WorkflowFn<
  { goal?: string; agentOptions: AgentOptions } & BaseWorkflowInput,
  true,
  CliToolRegistry
> = async (input, context) => {
  const workingDir = context.cwd ?? process.cwd()
  const agentContext: CliWorkflowContext = {
    ...context,
    workingDir,
    stateDir: path.join(workingDir, '.polka', 'agent-state'),
    sessionId: `agent-${Date.now()}-${randomUUID()}`,
    workflowInput: input,
  }
  const config = resolveAgentConfig(input.agentOptions, input.config?.agent)
  const goal = config.strategy === 'goal-directed' ? input.goal?.trim() : undefined
  if (config.strategy === 'goal-directed' && !goal) throw new Error('A goal is required for goal-directed mode')

  const agent = new AutonomousAgent(config, agentContext)
  try {
    await agent.initialize()
    if (goal) {
      await agent.setGoal(goal)
      await agent.run()
    } else {
      await agent.runContinuous()
    }
    return true
  } finally {
    await agent.cleanup()
  }
}

/**
 * Autonomous agent command
 *
 * Usage:
 *   bun run agent "Add user authentication"           # Goal-directed mode
 *   bun run agent --continuous                       # Continuous improvement mode
 *   bun run agent --preset conservative "Fix tests"  # Use preset configuration
 */
export async function runAgent(goal: string | undefined, options: Record<string, unknown>, _command: Command) {
  const workflowOptions = getBaseWorkflowOptions(_command)
  const parsed = z
    .object({
      continuous: z.boolean().optional(),
      approvalLevel: z.enum(['none', 'destructive', 'commits', 'all']).optional(),
      preset: z.string().optional(),
    })
    .parse(options)
  const agentOptions: AgentOptions = {
    ...(parsed.continuous ? { strategy: 'continuous-improvement' } : {}),
    ...(parsed.approvalLevel ? { approval: { level: parsed.approvalLevel } } : {}),
    ...(parsed.preset ? { preset: parsed.preset } : {}),
  }
  const completed = await runWorkflow(
    autonomousAgentWorkflow,
    { goal, agentOptions },
    {
      commandName: 'agent',
      context: workflowOptions,
      logger: workflowOptions.logger,
      interactive: workflowOptions.interactive,
    },
  )
  if (!completed) process.exitCode = 1
}

export const agentCommand = new Command('agent')
  .description('Run autonomous agent (experimental)')
  .argument('[goal]', 'Goal to achieve', '')
  .option('--continuous', 'Run in continuous improvement mode')
  .option('--preset <name>', 'Configuration preset')
  .option('--approval-level <level>', 'Approval level (none|destructive|commits|all)')
  .action(runAgent)
