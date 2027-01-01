import { describe, expect, test } from 'bun:test'
import { search } from '@polka-codes/core'
import { createWorkflowTestContext, formatModelRequest, jsonModelRound } from '../test/workflow-fixtures'
import type { WorkflowProgressEvent } from '../workflow-events'
import { fixWorkflow } from './fix.workflow'

describe('fixWorkflow', () => {
  const defaultInput = { interactive: false, additionalTools: {} }
  const success = { exitCode: 0, stdout: 'PASS', stderr: '' }
  const failure = { exitCode: 1, stdout: 'FAIL', stderr: 'Mysterious error' }

  test('runs an explicit command without configured checks or formatting', async () => {
    const { context, tools } = createWorkflowTestContext()
    const events: WorkflowProgressEvent[] = []
    tools.executeCommand.mockResolvedValue(success)

    const result = await fixWorkflow(
      {
        ...defaultInput,
        command: 'bun test',
        config: { scripts: { format: 'bun format', check: 'bun typecheck' } },
        onWorkflowProgress: (event) => {
          events.push(event)
        },
      },
      context,
    )

    expect(tools.executeCommand).toHaveBeenCalledTimes(1)
    expect(tools.executeCommand).toHaveBeenCalledWith({ command: 'bun test', shell: true, pipe: true })
    expect(events).toEqual([
      { kind: 'fix-started', command: 'bun test' },
      { kind: 'fix-succeeded', command: 'bun test' },
    ])
    expect(result).toStrictEqual({ success: true, summaries: [] })
  })

  test('should not fail when progress callback throws', async () => {
    const { context, tools, logger } = createWorkflowTestContext()
    tools.executeCommand.mockResolvedValue(success)

    const result = await fixWorkflow(
      {
        ...defaultInput,
        command: 'bun test',
        onWorkflowProgress: () => {
          throw new Error('callback failed')
        },
      },
      context,
    )

    expect(result).toStrictEqual({ success: true, summaries: [] })
    expect(logger.warn).toHaveBeenCalledWith('Workflow progress callback failed: callback failed')
  })

  test('should prompt for command when not provided', async () => {
    const { context, tools } = createWorkflowTestContext()
    const config = {
      scripts: {
        check: { command: 'bun typecheck', description: 'Check types' },
        test: 'bun test',
      },
    }

    tools.input.mockResolvedValue('bun typecheck && bun test')
    tools.executeCommand.mockResolvedValue(success)

    await fixWorkflow({ ...defaultInput, interactive: true, config }, context)

    expect(tools.input).toHaveBeenCalledWith({
      message: 'Please enter the command to run to identify issues:',
      default: 'bun typecheck && bun test',
    })
    expect(tools.executeCommand).toHaveBeenCalledWith({
      command: 'bun typecheck && bun test',
      shell: true,
      pipe: true,
    })
  })

  test('runs format before the configured check and skips unsupported workflow scripts', async () => {
    const { context, tools, logger } = createWorkflowTestContext()
    const events: WorkflowProgressEvent[] = []
    const config = {
      scripts: {
        check: 'bun typecheck',
        test: { workflow: 'test.yml' },
        format: { script: 'scripts/format.ts' },
      },
    }

    tools.executeCommand.mockResolvedValue(success)

    await fixWorkflow(
      {
        ...defaultInput,
        config,
        onWorkflowProgress: (event) => {
          events.push(event)
        },
      },
      context,
    )

    expect(logger.warn).toHaveBeenCalledWith('Workflow scripts are not yet supported in fix workflow')
    expect(tools.executeCommand.mock.calls.map(([args]) => args.command)).toEqual([
      expect.stringMatching(/bin\.ts['"] run format$/),
      'bun typecheck',
    ])
    expect(events).toEqual([
      { kind: 'fix-started', command: 'bun typecheck' },
      { kind: 'fix-succeeded', command: 'bun typecheck' },
    ])
  })

  test('should throw error when no command provided and user provides empty input', async () => {
    const { context, tools } = createWorkflowTestContext()
    tools.input.mockResolvedValue('')

    const promise = fixWorkflow({ ...defaultInput, interactive: true }, context)

    await expect(promise).rejects.toThrow('No command provided.')
  })

  test('should succeed after agent fixes the issue', async () => {
    const { context, tools } = createWorkflowTestContext()

    tools.executeCommand
      .mockResolvedValueOnce({ exitCode: 1, stdout: 'Running tests…\n', stderr: 'src/read.test.ts: expected [], received null\n' })
      .mockResolvedValueOnce({ exitCode: 0, stdout: 'All tests passed\n', stderr: '' })
    tools.generateText.mockResolvedValue(jsonModelRound({ summary: 'I did a fix' }))

    const result = await fixWorkflow(
      {
        ...defaultInput,
        command: 'bun test',
        task: 'Preserve empty input handling.',
        prompt: 'Keep the public return type stable.',
        config: { loadRules: { 'AGENTS.md': false, 'CLAUDE.md': false } },
      },
      context,
    )

    expect(tools.executeCommand).toHaveBeenCalledTimes(2)
    expect(tools.generateText).toHaveBeenCalledTimes(1)
    expect(result).toStrictEqual({ success: true, summaries: ['I did a fix'] })
    expect(formatModelRequest(tools.generateText.mock.calls[0][0])).toMatchSnapshot()
  })

  test('stateless mode skips memory in the fix agent pass', async () => {
    const { context, tools } = createWorkflowTestContext()

    tools.executeCommand.mockResolvedValueOnce(failure).mockResolvedValueOnce(success)
    tools.generateText.mockResolvedValue(jsonModelRound({ summary: 'Fixed without memory' }))
    tools.getMemoryContext.mockResolvedValue('memory content that should not be loaded')

    const result = await fixWorkflow({ ...defaultInput, command: 'bun test', stateless: true }, context)

    expect(result).toStrictEqual({ success: true, summaries: ['Fixed without memory'] })
    expect(tools.getMemoryContext).not.toHaveBeenCalled()
    expect(tools.updateMemory).not.toHaveBeenCalled()

    const request = formatModelRequest(tools.generateText.mock.calls[0][0])
    expect(request).not.toContain('Memory Usage')
    expect(request).not.toContain('memory content that should not be loaded')
  })

  test('checks the final allowed fix before declaring failure', async () => {
    const { context, tools } = createWorkflowTestContext()
    for (let i = 0; i < 10; i++) tools.executeCommand.mockResolvedValueOnce(failure)
    tools.executeCommand.mockResolvedValueOnce(success)
    tools.generateText.mockResolvedValue(jsonModelRound({ summary: 'Applied a fix' }))

    const result = await fixWorkflow({ ...defaultInput, command: 'bun test', stateless: true }, context)
    expect(result.success).toBe(true)
    expect(tools.generateText).toHaveBeenCalledTimes(10)
  })

  test('should fail after exhausting all retries', async () => {
    const { context, tools } = createWorkflowTestContext()

    const events: WorkflowProgressEvent[] = []
    for (let i = 0; i < 10; i++) tools.executeCommand.mockResolvedValueOnce(failure)
    tools.executeCommand.mockResolvedValueOnce({ exitCode: 7, stdout: 'x'.repeat(5000), stderr: 'last failure\n' })
    tools.generateText.mockResolvedValue(jsonModelRound({ summary: 'I did a fix' }))

    const result = await fixWorkflow(
      {
        ...defaultInput,
        command: 'bun test',
        onWorkflowProgress: (event) => {
          events.push(event)
        },
      },
      context,
    )

    expect(events).toEqual([
      { kind: 'fix-started', command: 'bun test' },
      { kind: 'fix-failed', command: 'bun test', exitCode: 7, outputExcerpt: expect.stringMatching(/^\.\.\.x+\n\nstderr:\nlast failure$/) },
    ])
    const last = events.at(-1)
    expect(last?.kind === 'fix-failed' && last.outputExcerpt?.length).toBe(4000)
    expect(tools.executeCommand).toHaveBeenCalledTimes(11)
    expect(tools.generateText).toHaveBeenCalledTimes(10)
    expect(result).toMatchSnapshot()
  })

  test('should return bailReason when agent cannot fix', async () => {
    const { context, tools } = createWorkflowTestContext()
    const events: WorkflowProgressEvent[] = []

    tools.executeCommand.mockResolvedValue(failure)
    tools.generateText.mockResolvedValue(jsonModelRound({ bailReason: 'Unable to identify the root cause of the error' }))

    const result = await fixWorkflow(
      {
        ...defaultInput,
        command: 'bun test',
        onWorkflowProgress: (event) => {
          events.push(event)
        },
      },
      context,
    )

    expect(tools.executeCommand).toHaveBeenCalledTimes(1)
    expect(tools.generateText).toHaveBeenCalledTimes(1)
    expect(events).toEqual([
      { kind: 'fix-started', command: 'bun test' },
      {
        kind: 'fix-failed',
        command: 'bun test',
        exitCode: 1,
        outputExcerpt: 'stdout:\nFAIL\n\nstderr:\nMysterious error',
      },
    ])
    expect(result).toMatchSnapshot()
  })

  test('should stop when the fix agent fails', async () => {
    const { context, tools } = createWorkflowTestContext()
    const events: WorkflowProgressEvent[] = []

    tools.executeCommand.mockResolvedValue(failure)
    tools.generateText.mockRejectedValue(new Error('provider unavailable'))

    const result = await fixWorkflow(
      {
        ...defaultInput,
        command: 'bun test',
        onWorkflowProgress: (event) => {
          events.push(event)
        },
      },
      context,
    )

    expect(tools.executeCommand).toHaveBeenCalledTimes(1)
    expect(tools.generateText).toHaveBeenCalledTimes(1)
    expect(events).toEqual([
      { kind: 'fix-started', command: 'bun test' },
      {
        kind: 'fix-failed',
        command: 'bun test',
        exitCode: 1,
        outputExcerpt: 'stdout:\nFAIL\n\nstderr:\nMysterious error',
      },
    ])
    expect(result).toEqual({ success: false, summaries: [], reason: 'Fix agent failed: provider unavailable' })
  })

  test('omits the output excerpt when a failed command prints nothing', async () => {
    const { context, tools } = createWorkflowTestContext()
    const events: WorkflowProgressEvent[] = []
    tools.executeCommand.mockResolvedValue({ exitCode: 2, stdout: '  ', stderr: '\n' })
    tools.generateText.mockResolvedValue(jsonModelRound({ bailReason: 'No diagnostics available.' }))

    await fixWorkflow(
      {
        ...defaultInput,
        command: 'bun test',
        onWorkflowProgress: (event) => {
          events.push(event)
        },
      },
      context,
    )

    expect(events.at(-1)).toStrictEqual({ kind: 'fix-failed', command: 'bun test', exitCode: 2 })
  })

  test('should pass additional tools to agent workflow', async () => {
    const { context, tools } = createWorkflowTestContext()
    tools.executeCommand.mockResolvedValueOnce(failure).mockResolvedValueOnce(success)
    tools.generateText.mockResolvedValue(jsonModelRound({ summary: 'I did a fix' }))

    await fixWorkflow(
      {
        ...defaultInput,
        command: 'bun test',
        additionalTools: { search, mcpTools: [{ ...search, name: 'fixture/lookup' }] },
      },
      context,
    )

    const request = tools.generateText.mock.calls[0][0]
    expect(Object.keys(request.tools).slice(-2)).toEqual(['search', 'fixture/lookup'])
    expect(request.tools.search.description).toBe(search.description)
  })
})
