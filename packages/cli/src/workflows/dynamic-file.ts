import { readFile } from 'node:fs/promises'
import { dirname, extname, join, resolve } from 'node:path'
import type { Logger, WorkflowFn } from '@polka-codes/core'
import { compileWorkflow, loadWorkflows, workflowContract } from '@polka-codes/workflow'
import { z } from 'zod'
import type { CliOptions } from '../options'
import { runWorkflow } from '../runWorkflow'
import type { CliToolRegistry } from '../workflow-tools'
import type { BaseWorkflowInput } from './workflow.utils'
import { compileExpression } from './workflow-expression'
import { catalog, executeWorkflow } from './workflow-host'

async function readProgram(path: string) {
  let content: string
  try {
    content = await readFile(path, 'utf8')
  } catch (cause) {
    return { success: false, error: `Error reading file '${path}': ${cause instanceof Error ? cause.message : String(cause)}` } as const
  }
  const result = compileWorkflow(content)
  if (!result.success) return { success: false, error: `Failed to parse workflow '${path}': ${result.error}` } as const
  return result
}

export async function loadWorkflowFile(path: string) {
  const root = await readProgram(path)
  if (!root.success) throw new Error(root.error)
  const entry = `repo/${root.data.name}`
  const linked = await loadWorkflows(
    entry,
    async (name) => {
      if (name === entry) return root
      if (!name.startsWith('repo/')) return { success: false, error: 'Expected a repo/ workflow or a supported system/ operation' }
      return readProgram(join(dirname(path), name.slice('repo/'.length) + extname(path)))
    },
    catalog,
  )
  if (!linked.success) throw new Error(linked.error)
  const expressions = new Map<string, ReturnType<typeof compileExpression>>()
  for (const program of Object.values(linked.data.programs)) {
    for (const source of Object.keys(program.bindings)) {
      try {
        expressions.set(source, compileExpression(source))
      } catch (cause) {
        throw new Error(`${program.name}: ${source}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
      }
    }
  }
  return { bundle: linked.data, expressions }
}

export async function runWorkflowFile(
  file: string,
  context: CliOptions & { logger: Logger },
  { task, input = {} }: { task?: string; input?: Record<string, unknown> } = {},
) {
  const { logger } = context
  const loaded = await loadWorkflowFile(resolve(context.baseDir ?? process.cwd(), file))
  const program = loaded.bundle.programs[loaded.bundle.entry]
  const args = z.json().parse(task === undefined ? input : { ...input, task })
  if (program.input !== undefined) {
    const parsed = workflowContract(program.input, new Map()).safeParse(args)
    if (!parsed.success) throw new Error(`Invalid input for ${program.name}: ${z.prettifyError(parsed.error)}`)
  }
  const workflow: WorkflowFn<BaseWorkflowInput, void, CliToolRegistry> = async (base, ctx) => {
    const output = await executeWorkflow(loaded, args, base, ctx)
    if (program.return !== undefined) logger.info(typeof output === 'string' ? output : JSON.stringify(output, null, 2))
  }
  logger.info(`Running workflow '${program.name}' from '${file}'.`)
  const result = await runWorkflow(workflow, {}, { commandName: 'workflow', context, logger, errorResult: 'structured' })
  if (result && result.errorType !== 'user_cancelled') throw new Error(result.reason)
}
