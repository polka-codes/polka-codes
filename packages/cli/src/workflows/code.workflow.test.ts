import { describe, expect, test } from 'bun:test'
import { createWorkflowTestContext, formatModelRequest, jsonModelRound } from '../test/workflow-fixtures'
import { codeWorkflow } from './code.workflow'

const direct = { mode: 'direct', interactive: false, additionalTools: {} } as const

describe('codeWorkflow', () => {
  test.each([
    { output: { reason: 'Missing requirements; cannot produce a plan.' }, reason: 'Missing requirements; cannot produce a plan.' },
    { output: { plan: '' }, reason: 'Planning produced no implementation plan.' },
    { output: { plan: '   ' }, reason: 'Planning produced no implementation plan.' },
  ])('stops before implementation when planning returns $output', async ({ output, reason }) => {
    const { context, tools, logger } = createWorkflowTestContext()
    tools.generateText.mockResolvedValueOnce(jsonModelRound(output))

    const result = await codeWorkflow({ task: 'Implement an unspecified change.', interactive: false, additionalTools: {} }, context)

    expect(result).toEqual({ success: false, reason, summaries: [] })
    expect(tools.generateText).toHaveBeenCalledTimes(1)
    expect(tools.executeCommand).not.toHaveBeenCalled()
    expect(tools.readFile).not.toHaveBeenCalled()
    expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('Phase 2:'))
  })

  test('a blank implementation summary cannot report success or enter the fix phase', async () => {
    const { context, tools } = createWorkflowTestContext()
    tools.generateText.mockResolvedValue(jsonModelRound({ summary: '  ' }))
    tools.executeCommand.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' })
    const result = await codeWorkflow({ ...direct, task: 'Change output', fixCommand: 'bun test' }, context)
    expect(result.success).toBe(false)
    expect(tools.executeCommand).not.toHaveBeenCalled()
    expect(tools.updateMemory).not.toHaveBeenCalled()
  })

  test('direct mode calls the implementation agent without planning', async () => {
    const task = 'Replace the generated test scaffold.'
    const { context, tools, logger } = createWorkflowTestContext()
    tools.generateText.mockResolvedValueOnce(jsonModelRound({ summary: 'Replaced scaffold.', bailReason: null }))

    const result = await codeWorkflow(
      {
        ...direct,
        task,
        skipFix: true,
      },
      context,
    )

    expect(result).toEqual({ success: true, summaries: ['Replaced scaffold.'] })
    expect(tools.generateText).toHaveBeenCalledTimes(1)
    const request = formatModelRequest(tools.generateText.mock.calls[0][0])
    expect(request).toContain(task)
    expect(request).not.toContain('## Your Plan')
    expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('Phase 1: Creating implementation plan'))
  })

  test('direct mode preserves additionalInstructions in the implementation system prompt', async () => {
    const { context, tools } = createWorkflowTestContext()
    tools.generateText.mockResolvedValueOnce(jsonModelRound({ summary: 'Implemented direct task.', bailReason: null }))

    await codeWorkflow(
      {
        ...direct,
        task: 'Implement the constrained edit.',
        skipFix: true,
        additionalInstructions: 'First edit must replace the scaffold.',
        config: { loadRules: { 'AGENTS.md': false, 'CLAUDE.md': false } },
      },
      context,
    )

    const firstInput = tools.generateText.mock.calls[0][0]
    expect(firstInput.messages.some((message) => message.role === 'system')).toBe(false)
    expect(firstInput.systemPrompt).toContain('First edit must replace the scaffold.')
    expect(firstInput.systemPrompt).toContain('Implement the provided task directly')
    expect(firstInput.systemPrompt).not.toContain('approved in Phase 1')
    expect(formatModelRequest(firstInput)).toMatchSnapshot()
  })

  test('direct mode returns explicit needs_context failures', async () => {
    const { context, tools } = createWorkflowTestContext()
    tools.generateText.mockResolvedValueOnce(
      jsonModelRound({
        summary: null,
        bailReason: 'Need the target file path before editing.',
        errorType: 'needs_context',
      }),
    )

    const result = await codeWorkflow(
      {
        ...direct,
        task: 'Modify the selected generated test.',
        skipFix: true,
      },
      context,
    )

    expect(result).toEqual({
      success: false,
      reason: 'Need the target file path before editing.',
      summaries: [],
      errorType: 'needs_context',
    })
  })

  test('stateless direct mode skips memory and broad default context', async () => {
    const { context, tools } = createWorkflowTestContext()
    tools.generateText.mockResolvedValueOnce(jsonModelRound({ summary: 'Implemented stateless task.', bailReason: null }))

    const result = await codeWorkflow(
      {
        ...direct,
        task: 'Implement only the requested file generation.',
        skipFix: true,
        stateless: true,
      },
      context,
    )

    const firstInput = tools.generateText.mock.calls[0][0]

    expect(result).toEqual({ success: true, summaries: ['Implemented stateless task.'] })
    expect(tools.getMemoryContext).not.toHaveBeenCalled()
    expect(tools.updateMemory).not.toHaveBeenCalled()
    expect(firstInput.systemPrompt).not.toContain('Memory Usage')
    expect(firstInput.systemPrompt).not.toContain('Project Instructions')
    expect(formatModelRequest(firstInput)).not.toContain('<file_list')
  })

  test('stateless planned mode skips memory across planning and implementation', async () => {
    const { context, tools } = createWorkflowTestContext()
    tools.generateText
      .mockResolvedValueOnce(jsonModelRound({ plan: '1. Implement the requested change.', files: [] }))
      .mockResolvedValueOnce(jsonModelRound({ summary: 'Implemented stateless planned task.', bailReason: null }))

    const result = await codeWorkflow(
      {
        task: 'Implement through stateless planning.',
        interactive: false,
        skipFix: true,
        stateless: true,
        additionalTools: {},
      },
      context,
    )

    expect(result).toEqual({ success: true, summaries: ['Implemented stateless planned task.'] })
    expect(tools.generateText).toHaveBeenCalledTimes(2)
    expect(tools.getMemoryContext).not.toHaveBeenCalled()
    expect(tools.updateMemory).not.toHaveBeenCalled()
  })

  test('skipFix prevents the post-implementation fix phase', async () => {
    const { context, tools, logger } = createWorkflowTestContext()
    tools.generateText.mockResolvedValueOnce(jsonModelRound({ summary: 'Implemented without fix.', bailReason: null }))

    await codeWorkflow(
      {
        ...direct,
        task: 'Implement without running checks.',
        skipFix: true,
        fixCommand: 'cargo check --tests -p pallet-example',
      },
      context,
    )

    expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('Checking for errors'))
    expect(tools.executeCommand).not.toHaveBeenCalled()
  })

  test('does not mask implementation errors with a passing fix phase', async () => {
    const { context, tools } = createWorkflowTestContext()
    tools.generateText.mockRejectedValue(new Error('implementation crashed'))

    const result = await codeWorkflow(
      {
        ...direct,
        task: 'Generate a Rust test.',
      },
      context,
    )

    expect(result).toEqual({ success: false, reason: 'implementation crashed', summaries: [] })
    expect(tools.executeCommand).not.toHaveBeenCalled()
  })

  test.each([
    { fixCommand: 'cargo check --tests -p pallet-example', expected: 'cargo check --tests -p pallet-example' },
    { fixCommand: undefined, expected: 'bun typecheck' },
  ])('direct mode runs $expected with the configured check as the default', async ({ fixCommand, expected }) => {
    const { context, tools } = createWorkflowTestContext()
    tools.generateText.mockResolvedValueOnce(jsonModelRound({ summary: 'Implemented with checks.', bailReason: null }))
    tools.executeCommand.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' })
    const result = await codeWorkflow(
      {
        ...direct,
        task: 'Generate a Rust test.',
        stateless: true,
        fixCommand,
        config: { scripts: { check: 'bun typecheck' } },
      },
      context,
    )
    expect(result).toEqual({ success: true, summaries: ['Implemented with checks.'] })
    expect(tools.executeCommand).toHaveBeenCalledExactlyOnceWith({ command: expected, shell: true, pipe: true })
  })

  test('default mode still enters the planning path', async () => {
    const { context, tools, logger } = createWorkflowTestContext()
    tools.generateText
      .mockResolvedValueOnce(jsonModelRound({ plan: '1. Modify the target file.', files: [] }))
      .mockResolvedValueOnce(jsonModelRound({ summary: 'Implemented planned task.', bailReason: null }))

    const result = await codeWorkflow(
      {
        task: 'Implement through the normal planned workflow.',
        interactive: false,
        skipFix: true,
        additionalTools: {},
      },
      context,
    )

    expect(result).toEqual({ success: true, summaries: ['Implemented planned task.'] })
    expect(tools.generateText).toHaveBeenCalledTimes(2)
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Phase 1: Creating implementation plan'))
    expect(formatModelRequest(tools.generateText.mock.calls[1][0])).toContain('<plan>')
  })

  test('planned mode preserves configured rules in the planning context', async () => {
    const { context, tools } = createWorkflowTestContext()
    tools.generateText
      .mockResolvedValueOnce(
        jsonModelRound({ plan: '1. Update the existing helper. 2. Verify its empty-input behavior.', files: ['src/helper.ts'] }),
      )
      .mockResolvedValueOnce(jsonModelRound({ summary: 'Implemented with configured context.', bailReason: null }))
    tools.readFile.mockResolvedValue('file content')
    const config = {
      rules: 'Keep the planner-specific contract.',
      loadRules: {
        'AGENTS.md': false,
        'CLAUDE.md': false,
      },
    }

    const result = await codeWorkflow(
      {
        task: 'Update the helper and preserve the existing empty-input behavior.',
        files: [
          { type: 'file', mediaType: 'text/plain', filename: 'requirements.txt', data: 'UHJlc2VydmUgZW1wdHkgaW5wdXQu' },
          { type: 'image', mediaType: 'image/png', image: 'iVBORw0KGgo=' },
        ],
        interactive: false,
        skipFix: true,
        config,
        additionalTools: {},
      },
      context,
    )

    expect(result).toEqual({ success: true, summaries: ['Implemented with configured context.'] })
    const requests = tools.generateText.mock.calls.map(([input]) => formatModelRequest(input))
    expect(requests[0]).toContain('<rules>\nKeep the planner-specific contract.\n</rules>')
    expect(requests[1]).toContain('Update the helper and preserve the existing empty-input behavior.')
    for (const request of requests) expect(request).toMatchSnapshot()
  })
})
