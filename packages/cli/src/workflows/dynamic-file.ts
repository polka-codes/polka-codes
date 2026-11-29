import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
  createDynamicWorkflow,
  type DynamicWorkflowRegistry,
  type Logger,
  parseDynamicWorkflowDefinition,
  type WorkflowFn,
} from '@polka-codes/core'
import type { CliOptions } from '../options'
import { runWorkflow } from '../runWorkflow'
import { toolHandlers } from '../tool-implementations'
import { commitWorkflow } from './commit.workflow'
import { fixWorkflow } from './fix.workflow'
import { planWorkflow } from './plan.workflow'
import { prWorkflow } from './pr.workflow'
import { reviewWorkflow } from './review.workflow'
import type { BaseWorkflowInput } from './workflow.utils'

export async function runWorkflowFile(
  file: string,
  context: CliOptions & { logger: Logger },
  { name, task, input = {} }: { name?: string; task?: string; input?: Record<string, unknown> } = {},
) {
  const { logger } = context
  let content: string
  try {
    content = await readFile(resolve(context.baseDir ?? process.cwd(), file), 'utf8')
  } catch (cause) {
    throw new Error(`Error reading file '${file}': ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
  }

  const parsed = parseDynamicWorkflowDefinition(content)
  if (!parsed.success) throw new Error(`Failed to parse workflow: ${parsed.error}`)

  const { definition } = parsed
  const names = Object.keys(definition.workflows)
  if (!names.length) throw new Error('No workflows found in file.')
  const workflowId = name ?? (names.includes('main') ? 'main' : names.length === 1 ? names[0] : undefined)
  if (!workflowId) {
    throw new Error(`Multiple workflows found and no 'main' workflow. Choose one with --workflow <name>: ${names.join(', ')}`)
  }
  if (!names.includes(workflowId)) {
    throw new Error(`Workflow '${workflowId}' not found in file. Available workflows: ${names.join(', ')}`)
  }

  const runner = createDynamicWorkflow(definition, {
    toolInfo: [...toolHandlers.values()],
    builtInWorkflows: { plan: planWorkflow, fix: fixWorkflow, review: reviewWorkflow, commit: commitWorkflow, pr: prWorkflow },
  })
  const firstInput = definition.workflows[workflowId].inputs?.[0]
  const workflowInput = task !== undefined && firstInput ? { ...input, [firstInput.id]: task } : input
  const workflow: WorkflowFn<BaseWorkflowInput, unknown, DynamicWorkflowRegistry> = (builtInInput, workflowContext) =>
    runner(workflowId, workflowInput, workflowContext, builtInInput)

  logger.info(`Running workflow '${workflowId}' from '${file}'.`)
  const result = await runWorkflow(workflow, {}, { commandName: 'workflow', context, logger, errorResult: 'structured' })
  if (result && typeof result === 'object' && 'success' in result && result.success === false) {
    if ('errorType' in result && result.errorType === 'user_cancelled') return
    throw new Error('reason' in result && typeof result.reason === 'string' ? result.reason : 'Workflow failed.')
  }
}
