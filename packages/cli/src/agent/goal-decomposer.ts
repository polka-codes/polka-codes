import { agentWorkflow, buildStructuredOutput, listFiles, readFile, searchFiles } from '@polka-codes/core'
import { z } from 'zod'
import type { CodeWorkflowInput } from '../workflows/code.workflow'
import { formatPromptSection } from '../workflows/prompts/shared'
import { WORKFLOW_MAPPING } from './constants'
import type { CliWorkflowContext, GoalDecompositionResult } from './types'
import { Priority } from './types'

/**
 * Schema for goal decomposition result
 */
const GoalTaskSchema = z.object({
  title: z.string().min(5),
  description: z.string().min(10),
  type: z.enum(['feature', 'bugfix', 'refactor', 'test', 'docs', 'other']),
  priority: z.enum(['critical', 'high', 'medium', 'low', 'trivial']),
  complexity: z.enum(['low', 'medium', 'high']),
  estimatedTime: z.number().min(1).describe('Estimated effort in minutes.'),
  files: z.array(z.string()).optional().describe('Likely project-relative paths. Omit if unknown.'),
  dependencies: z.array(z.string()).optional().describe('Exact titles of prerequisite tasks in this response.'),
})

const GoalDecompositionSchema = z.object({
  requirements: z.array(z.string()).min(1),
  highLevelPlan: z.string().min(10),
  tasks: z.array(GoalTaskSchema).min(1),
  risks: z.array(z.string()),
})

type GoalTask = z.infer<typeof GoalTaskSchema>

const PRIORITIES: Record<GoalTask['priority'], Priority> = {
  critical: Priority.CRITICAL,
  high: Priority.HIGH,
  medium: Priority.MEDIUM,
  low: Priority.LOW,
  trivial: Priority.TRIVIAL,
}

const GOAL_DECOMPOSITION_PROMPT = `Turn <goal> into the fewest repository-grounded tasks needed to achieve it. Inspect the project as needed and use <codebase_context> and tool results as evidence.

Give each task a unique title and a description that an agent can execute, including its acceptance criteria and relevant constraints. Use dependencies only for real prerequisites, with no cycles. Include material risks and use an empty array when there are none.

Use critical priority for data loss, security regressions, or broken builds, high for other major failures, and medium for routine work. Reserve low and trivial for low-impact work. Use low complexity under 30 minutes, medium for 30–60 minutes, and high above 60 minutes.`

/**
 * Decomposes a high-level goal into actionable tasks
 */
export class GoalDecomposer {
  #context: CliWorkflowContext

  constructor(context: CliWorkflowContext) {
    this.#context = context
  }

  /**
   * Decompose goal into implementation plan
   */
  async decompose(goal: string): Promise<GoalDecompositionResult> {
    this.#context.logger.info(`[GoalDecomposer] Analyzing goal: ${goal}`)

    const codebaseContext = await this.#gatherCodebaseContext()
    const userMessage = [formatPromptSection('goal', goal), codebaseContext ? formatPromptSection('codebase_context', codebaseContext) : '']
      .filter(Boolean)
      .join('\n\n')
    const result = await agentWorkflow(
      {
        systemPrompt: GOAL_DECOMPOSITION_PROMPT,
        userMessage: [{ role: 'user', content: userMessage }],
        tools: [listFiles, readFile, searchFiles],
        ...buildStructuredOutput(GoalDecompositionSchema),
      },
      this.#context,
    )
    if (result.type !== 'Exit') throw new Error(`Agent workflow failed: ${result.error.message}`)

    const { tasks: proposedTasks, requirements, highLevelPlan, risks } = result.object
    const createdAt = Date.now()
    const tasks = proposedTasks.map((t, i) => {
      const description = t.type === 'test' ? `Add tests for: ${t.description}` : t.description
      const files = t.files ?? []
      const fileContext = files.length > 0 ? `Relevant files:\n${files.join('\n')}` : undefined

      return {
        id: `task-${createdAt}-${i}`,
        type: t.type,
        title: t.title,
        description: t.description,
        priority: PRIORITIES[t.priority],
        complexity: t.complexity,
        dependencies: t.dependencies ?? [],
        estimatedTime: t.estimatedTime,
        status: 'pending' as const,
        files,
        workflow: WORKFLOW_MAPPING[t.type],
        workflowInput: { task: [description, fileContext].filter(Boolean).join('\n\n') } satisfies Pick<CodeWorkflowInput, 'task'>,
        retryCount: 0,
        createdAt,
      }
    })

    return { goal, requirements, highLevelPlan, tasks, risks }
  }

  async #gatherCodebaseContext(): Promise<string> {
    const context: string[] = []

    try {
      // Include paths outside src so monorepos get useful repository context too.
      const { exitCode, stdout } = await this.#context.tools.executeCommand({
        command: 'git',
        args: ['ls-files', '-z'],
      })

      const files = exitCode === 0 ? stdout.split('\0').filter(Boolean).slice(0, 20) : []
      if (files.length > 0) {
        context.push(`Tracked file sample:\n${files.map((file) => `- ${JSON.stringify(file)}`).join('\n')}`)
      }
    } catch (_error) {
      // Failed to get structure, continue without it
    }

    try {
      // Get package.json info
      const pkgContent = await this.#context.tools.readFile({ path: 'package.json' })
      if (pkgContent) {
        const pkg = JSON.parse(pkgContent)

        if (typeof pkg.name === 'string') context.push(`Package: ${pkg.name}`)
        if (typeof pkg.description === 'string') context.push(`Description: ${pkg.description}`)
      }
    } catch (_error) {
      // No package.json, continue without it
    }

    return context.join('\n\n')
  }
}
