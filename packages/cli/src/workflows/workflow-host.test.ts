import { expect, test } from 'bun:test'
import { makeStepFn } from '@polka-codes/core'
import { compileWorkflow, linkWorkflows } from '@polka-codes/workflow'
import { UserCancelledError } from '../errors'
import { createWorkflowTestContext } from '../test/workflow-fixtures'
import { compileExpressions } from './workflow-expression'
import { catalog, executeWorkflow } from './workflow-host'

function setup(steps: string, interactive = false) {
  const source = compileWorkflow(`name: main\nsteps: ${steps}`)
  if (!source.success) throw new Error(source.error)
  const result = linkWorkflows('repo/main', [{ source: 'repo', program: source.data }], catalog)
  if (!result.success) throw new Error(result.error)
  const { context, tools } = createWorkflowTestContext()
  context.step = makeStepFn()
  const expressions = compileExpressions(result.data)
  const execute = () => executeWorkflow({ bundle: result.data, expressions }, {}, { interactive, additionalTools: {} }, context)
  return { execute, tools, context }
}

test('a declined prompt stops before a write even inside a tolerant step', async () => {
  const { execute, tools } = setup('[{confirm: Publish, onError: continue}, {tool: writeToFile}]', true)
  tools.confirm.mockResolvedValue(false)
  await expect(execute()).rejects.toThrow(UserCancelledError)
  expect(tools.invokeTool).not.toHaveBeenCalled()
})

test('a noninteractive loop cannot approve its own extension', async () => {
  const { execute, tools } = setup('[{repeat: [{tool: readFile, input: {path: a}}], until: false, maxIterations: 1}]')
  tools.invokeTool.mockResolvedValue({ success: true, message: { type: 'text', value: 'data' } })
  await expect(execute()).rejects.toThrow('iterations limit')
  expect(tools.invokeTool).toHaveBeenCalledTimes(1)
  expect(tools.confirm).not.toHaveBeenCalled()
})

test('native calls honor the CLI interaction mode and preserve failure handling', async () => {
  const { execute, tools } = setup('[{system/commit: {}, onError: continue}]')
  tools.printChangeFile.mockResolvedValue({ stagedFiles: [], unstagedFiles: [] })
  expect(await execute()).toEqual({ ok: false, error: expect.stringContaining('No files to commit') })
  expect(tools.createCommit).not.toHaveBeenCalled()
})

test('a missing optional label does not prevent a step from running', async () => {
  const { execute, tools } = setup('[{label: "$input.missing + 1", tool: readFile, input: {path: a}}]')
  tools.invokeTool.mockResolvedValue({ success: true, message: { type: 'text', value: 'data' } })
  expect(await execute()).toBe('data')
})

test('native workflow inputs cannot override the CLI interaction mode', async () => {
  const { execute, tools } = setup('[{system/commit: {interactive: true}}]')
  await expect(execute()).rejects.toThrow('interactive')
  expect(tools.printChangeFile).not.toHaveBeenCalled()
})
