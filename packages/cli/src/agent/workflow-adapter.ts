import type { StepFn, StepOptions } from '@polka-codes/core'
import type { CliToolRegistry } from '../workflow-tools'
import type { BaseWorkflowInput } from '../workflows'
import type { CodeWorkflowInput } from '../workflows/code.workflow'
import type { CommitWorkflowInput } from '../workflows/commit.workflow'
import type { FixWorkflowInput } from '../workflows/fix.workflow'
import type { PlanWorkflowInput } from '../workflows/plan.workflow'
import type { ReviewWorkflowInput } from '../workflows/review.workflow'
import { WorkflowInvocationError } from './errors'
import type { CliWorkflowContext, ToolRegistry, WorkflowExecutionResult } from './types'

function withCancellation<TTools extends ToolRegistry>(
  context: CliWorkflowContext<TTools>,
  signal: AbortSignal,
): CliWorkflowContext<TTools> {
  const step: StepFn = async <T>(name: string, ...args: [() => Promise<T>] | [StepOptions, () => Promise<T>]) => {
    signal.throwIfAborted()
    const run = args.length === 1 ? args[0] : args[1]
    const checked = async () => {
      signal.throwIfAborted()
      const result = await run()
      signal.throwIfAborted()
      return result
    }
    const result = args.length === 1 ? await context.step(name, checked) : await context.step(name, args[0], checked)
    signal.throwIfAborted()
    return result
  }
  const tools = new Proxy(context.tools, {
    get(target, name, receiver) {
      const tool: unknown = Reflect.get(target, name, receiver)
      if (typeof tool !== 'function') return tool
      return async (input: unknown) => {
        signal.throwIfAborted()
        const cancellable = name === 'generateText' || name === 'invokeTool' || name === 'executeCommand'
        const argument = cancellable && input !== null && typeof input === 'object' ? { ...input, signal } : input
        const result: unknown = await tool.call(target, argument)
        signal.throwIfAborted()
        return result
      }
    },
  })
  return { ...context, signal, step, tools }
}

export async function invokeWorkflow<TTools extends ToolRegistry = CliToolRegistry>(
  workflowName: string,
  input: unknown,
  context: CliWorkflowContext<TTools>,
  signal?: AbortSignal,
): Promise<WorkflowExecutionResult> {
  signal?.throwIfAborted()
  const cancellation = signal && context.signal ? AbortSignal.any([signal, context.signal]) : (signal ?? context.signal)
  const cliContext = (cancellation ? withCancellation(context, cancellation) : context) as CliWorkflowContext<CliToolRegistry>
  const workflowInput = { ...context.workflowInput, ...(input as Record<string, unknown>) }

  try {
    // Load workflows lazily to avoid circular imports.
    switch (workflowName) {
      case 'code': {
        const { codeWorkflow } = await import('../workflows/code.workflow')
        const result = await codeWorkflow(workflowInput as CodeWorkflowInput & BaseWorkflowInput, cliContext)
        if (!result.success) return { success: false, error: new Error(result.reason || 'Code workflow failed') }
        return { success: true, data: result, output: result.summaries.join('\n') }
      }
      case 'fix': {
        const { fixWorkflow } = await import('../workflows/fix.workflow')
        const result = await fixWorkflow(workflowInput as FixWorkflowInput & BaseWorkflowInput, cliContext)
        if (!result.success) return { success: false, error: new Error(result.reason || 'Fix workflow failed') }
        return { success: true, data: result, output: result.summaries.join('\n') || 'Fix applied' }
      }
      case 'plan': {
        const { planWorkflow } = await import('../workflows/plan.workflow')
        const result = await planWorkflow(workflowInput as PlanWorkflowInput & BaseWorkflowInput, cliContext)
        if (result.reason || !result.plan.trim()) {
          return { success: false, error: new Error(result.reason || 'The planner returned no plan') }
        }
        return { success: true, data: result, output: result.plan }
      }
      case 'review': {
        const { reviewWorkflow } = await import('../workflows/review.workflow')
        const result = await reviewWorkflow(workflowInput as ReviewWorkflowInput & BaseWorkflowInput, cliContext)
        return { success: true, data: result, output: result.overview || 'Review complete' }
      }
      case 'commit': {
        const { commitWorkflow } = await import('../workflows/commit.workflow')
        const result = await commitWorkflow(workflowInput as CommitWorkflowInput & BaseWorkflowInput, cliContext)
        if (typeof result === 'string') return { success: true, data: result, output: `Committed: ${result}` }
        return { success: true, data: null, output: 'Commit workflow completed' }
      }
    }
  } catch (error) {
    throw new WorkflowInvocationError(
      workflowName,
      error instanceof Error ? error.message : String(error),
      error instanceof Error ? error : undefined,
    )
  }
  throw new WorkflowInvocationError(workflowName, `Unknown workflow: ${workflowName}`)
}
