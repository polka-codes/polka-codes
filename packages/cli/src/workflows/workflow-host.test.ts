import { expect, test } from 'bun:test'
import { makeStepFn } from '@polka-codes/core'
import { compileWorkflow, linkWorkflows } from '@polka-codes/workflow'
import { UserCancelledError } from '../errors'
import type { CliWorkflowContext } from '../runWorkflow'
import { createWorkflowTestContext, jsonModelRound } from '../test/workflow-fixtures'
import type { CliToolRegistry } from '../workflow-tools'
import { compileExpressions } from './workflow-expression'
import { catalog, executeWorkflow } from './workflow-host'

function setup(steps: string, interactive = false, child?: string) {
  const source = compileWorkflow(`name: main\nsteps: ${steps}`)
  if (!source.success) throw new Error(source.error)
  const programs = [source.data]
  if (child) {
    const compiled = compileWorkflow(child)
    if (!compiled.success) throw new Error(compiled.error)
    programs.push(compiled.data)
  }
  const result = linkWorkflows(
    'repo/main',
    programs.map((program) => ({ source: 'repo', program })),
    catalog,
  )
  if (!result.success) throw new Error(result.error)
  const fixture = createWorkflowTestContext()
  const { tools } = fixture
  const context: CliWorkflowContext<CliToolRegistry> = { ...fixture.context, step: makeStepFn() }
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

test('invalid native arguments and unsupported effort fail before execution', () => {
  expect(() => setup('[{tool: writeToFile}, {system/commit: Save}]')).toThrow('expected object')
  expect(() => setup('[{system/commit: {files: $input.files, all: yes}}]')).toThrow('expected boolean')
  expect(() => setup('[{system/commit: {interactive: true}}]')).toThrow('interactive')
  expect(() => setup('[{prompt: Inspect, effort: high}]')).toThrow('CLI configuration')
  expect(() => setup('[{system/commit: {}, effort: high}]')).toThrow('CLI configuration')
})

test('native arguments can reference previous results and are checked after resolution', async () => {
  const { execute, tools } = setup('[{tool: readFile, input: {path: a}}, {system/commit: {all: $}}]')
  tools.invokeTool.mockResolvedValue({ success: true, message: { type: 'text', value: 'invalid' } })
  await expect(execute()).rejects.toThrow('boolean')
  expect(tools.printChangeFile).not.toHaveBeenCalled()
})

test('polling allows read-only children and rejects mutations in their bodies', async () => {
  const steps = '[{waitUntil: true, interval: 1s, do: [repo/status]}]'
  const { execute, tools } = setup(steps, false, 'name: status\nsteps: [{tool: readFile, input: {path: a}}]')
  tools.invokeTool.mockResolvedValue({ success: true, message: { type: 'text', value: 'ready' } })
  expect(await execute()).toBe('ready')
  expect(() => setup(steps, false, 'name: status\nsteps: [{tool: writeToFile}]')).toThrow('repo/status')
})

test('a missing parent cannot authorize a write through a nested comparison', async () => {
  const { execute, tools } = setup('[{tool: writeToFile, input: {path: out, content: yes}, if: $input.settings.enabled !== false}]')
  await expect(execute()).rejects.toThrow('enabled')
  expect(tools.invokeTool).not.toHaveBeenCalled()
  const optional = setup('[{tool: readFile, input: {path: a}, if: $input.enabled !== false}]')
  optional.tools.invokeTool.mockResolvedValue({ success: true, message: { type: 'text', value: 'ready' } })
  expect(await optional.execute()).toBe('ready')
})

test('an empty native plan stops before reading files, saving memory or running later tools', async () => {
  const { execute, tools } = setup('[{system/plan: {task: Inspect}}, {tool: writeToFile, input: {path: out, content: done}}]')
  tools.generateText.mockResolvedValue(jsonModelRound({ plan: '   ', files: ['src/example.ts'] }))
  await expect(execute()).rejects.toThrow('Planning produced no implementation plan')
  expect(tools.updateMemory).not.toHaveBeenCalled()
  expect(tools.readFile).not.toHaveBeenCalledWith({ path: 'src/example.ts' })
  expect(tools.invokeTool).not.toHaveBeenCalled()
})

test('an explicit fix must run a check before dependent steps', async () => {
  expect(() => setup('[{system/fix: {command: "   "}}]')).toThrow('Expected a non-empty command')
  const missing = setup('[{system/fix: {}}, {tool: writeToFile, input: {path: out, content: done}}]')
  await expect(missing.execute()).rejects.toThrow('No command provided')
  expect(missing.tools.invokeTool).not.toHaveBeenCalled()

  const configured = setup('[{system/fix: {command: "bun test"}}]')
  configured.tools.executeCommand.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' })
  expect(await configured.execute()).toMatchObject({ success: true })
  expect(configured.tools.executeCommand).toHaveBeenCalledTimes(1)
})

test('cancelling a reviewer stops the remaining branches and synthesis', async () => {
  const { execute, context, tools } = setup(
    '[{each: {models: advanced, limit: 2}, async: true, id: reports, do: [{confirm: Continue}, {prompt: Inspect}]}, {prompt: Summarize, input: $reports}]',
    true,
  )
  context.selectModels = () => [context, context]
  tools.confirm.mockResolvedValue(false)
  await expect(execute()).rejects.toThrow(UserCancelledError)
  expect(tools.confirm).toHaveBeenCalledTimes(1)
  expect(tools.generateText).not.toHaveBeenCalled()
})

test('nested selections of the same tier preserve the outer reviewer across step replay', async () => {
  const { execute, context, tools } = setup(
    `
  - each: {models: advanced, limit: 1}
    do:
      - prompt: First
      - each: {models: advanced, limit: 1}
        do: [{prompt: Second}]
      - confirm: Continue
      - prompt: Third`,
    true,
  )
  const reviewers = ['outer', 'inner'].map((name) => {
    const reviewer = createWorkflowTestContext()
    reviewer.tools.generateText.mockResolvedValue(jsonModelRound({ name }))
    return reviewer.context
  })
  context.selectModels = () => reviewers.splice(0, 1)
  tools.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  await expect(execute()).rejects.toThrow(UserCancelledError)
  expect(await execute()).toEqual(['{"name":"outer"}'])
})
