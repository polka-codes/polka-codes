import { describe, expect, test } from 'bun:test'
import type { LoadedConfig } from '@polka-codes/cli-shared'
import { type AgentToolRegistry, createContext, type JsonResponseMessage, type StepFn, type WorkflowTools } from '@polka-codes/core'
import { createAgentModelRound, formatModelRequest } from '../test/workflow-fixtures'
import type { CliToolRegistry } from '../workflow-tools'
import { codeWorkflow } from './code.workflow'

function jsonResponse(object: unknown): JsonResponseMessage {
  return {
    role: 'assistant',
    content: `\`\`\`json
${JSON.stringify(object)}
\`\`\``,
  }
}

function textParts(input: unknown): string[] {
  if (!input || typeof input !== 'object' || !('messages' in input)) {
    return []
  }
  const messages = (input as { messages: { content: unknown }[] }).messages
  return messages.flatMap((message) => {
    if (typeof message.content === 'string') {
      return [message.content]
    }
    if (Array.isArray(message.content)) {
      return message.content.flatMap((part) => {
        if (part && typeof part === 'object' && 'type' in part && part.type === 'text' && 'text' in part) {
          return [String(part.text)]
        }
        return []
      })
    }
    return []
  })
}

function createHarness(responses: JsonResponseMessage[]) {
  const remainingResponses = [...responses]
  const generateTextInputs: unknown[] = []
  const executeCommandInputs: unknown[] = []
  const toolCalls: string[] = []
  const infoMessages: string[] = []

  const tools = new Proxy({} as WorkflowTools<CliToolRegistry>, {
    get(_target, prop) {
      return async (input: unknown) => {
        const toolName = String(prop)
        toolCalls.push(toolName)

        switch (toolName) {
          case 'taskEvent':
            return undefined
          case 'getMemoryContext':
            return ''
          case 'generateText': {
            generateTextInputs.push(input)
            const response = remainingResponses.shift()
            if (!response) {
              throw new Error('No generateText response queued')
            }
            return createAgentModelRound([response])
          }
          case 'updateMemory':
            return undefined
          case 'readFile':
            return 'file content'
          case 'executeCommand':
            executeCommandInputs.push(input)
            return { exitCode: 0, stdout: '', stderr: '' }
          default:
            throw new Error(`Unexpected tool call: ${toolName}`)
        }
      }
    },
  })

  const logger = {
    debug: () => {},
    info: (...args: unknown[]) => {
      infoMessages.push(args.map(String).join(' '))
    },
    warn: () => {},
    error: () => {},
  }

  return {
    context: createContext<CliToolRegistry>(tools, undefined, logger),
    generateTextInputs,
    executeCommandInputs,
    infoMessages,
    toolCalls,
  }
}

describe('codeWorkflow', () => {
  test.each([
    { output: { reason: 'Missing requirements; cannot produce a plan.' }, reason: 'Missing requirements; cannot produce a plan.' },
    { output: { plan: '' }, reason: 'Planning produced no implementation plan.' },
    { output: { plan: '   ' }, reason: 'Planning produced no implementation plan.' },
  ])('stops before implementation when planning returns $output', async ({ output, reason }) => {
    const harness = createHarness([jsonResponse(output)])

    const result = await codeWorkflow(
      { task: 'Implement an unspecified change.', interactive: false, additionalTools: {} },
      harness.context,
    )

    expect(result).toEqual({ success: false, reason, summaries: [] })
    expect(harness.generateTextInputs).toHaveLength(1)
    expect(harness.executeCommandInputs).toHaveLength(0)
    expect(harness.toolCalls).not.toContain('readFile')
    expect(harness.infoMessages.join('\n')).not.toContain('Phase 2:')
  })

  test('direct mode calls the implementation agent without planning', async () => {
    const task = 'Replace the generated test scaffold.'
    const harness = createHarness([jsonResponse({ summary: 'Replaced scaffold.', bailReason: null })])

    const result = await codeWorkflow(
      {
        task,
        mode: 'direct',
        interactive: false,
        skipFix: true,
        additionalTools: {},
      },
      harness.context,
    )

    expect(result).toEqual({ success: true, summaries: ['Replaced scaffold.'] })
    expect(harness.generateTextInputs).toHaveLength(1)
    expect(textParts(harness.generateTextInputs[0]).join('\n')).toContain(task)
    expect(textParts(harness.generateTextInputs[0]).join('\n')).not.toContain('## Your Plan')
    expect(harness.infoMessages.join('\n')).not.toContain('Phase 1: Creating implementation plan')
  })

  test('direct mode preserves additionalInstructions in the implementation system prompt', async () => {
    const harness = createHarness([jsonResponse({ summary: 'Implemented direct task.', bailReason: null })])

    await codeWorkflow(
      {
        task: 'Implement the constrained edit.',
        mode: 'direct',
        interactive: false,
        skipFix: true,
        additionalInstructions: 'First edit must replace the scaffold.',
        config: { loadRules: { 'AGENTS.md': false, 'CLAUDE.md': false } },
        additionalTools: {},
      },
      harness.context,
    )

    const firstInput = harness.generateTextInputs[0] as { messages: { role: string; content: string }[]; systemPrompt?: string }
    expect(firstInput.messages.some((message) => message.role === 'system')).toBe(false)
    expect(firstInput.systemPrompt).toContain('First edit must replace the scaffold.')
    expect(firstInput.systemPrompt).toContain('Implement the provided task directly')
    expect(firstInput.systemPrompt).not.toContain('approved in Phase 1')
    expect(formatModelRequest(harness.generateTextInputs[0] as AgentToolRegistry['generateText']['input'])).toMatchSnapshot()
  })

  test('direct mode returns explicit needs_context failures', async () => {
    const harness = createHarness([
      jsonResponse({
        summary: null,
        bailReason: 'Need the target file path before editing.',
        errorType: 'needs_context',
      }),
    ])

    const result = await codeWorkflow(
      {
        task: 'Modify the selected generated test.',
        mode: 'direct',
        interactive: false,
        skipFix: true,
        additionalTools: {},
      },
      harness.context,
    )

    expect(result).toEqual({
      success: false,
      reason: 'Need the target file path before editing.',
      summaries: [],
      errorType: 'needs_context',
    })
  })

  test('stateless direct mode skips memory and broad default context', async () => {
    const harness = createHarness([jsonResponse({ summary: 'Implemented stateless task.', bailReason: null })])

    const result = await codeWorkflow(
      {
        task: 'Implement only the requested file generation.',
        mode: 'direct',
        interactive: false,
        skipFix: true,
        stateless: true,
        additionalTools: {},
      },
      harness.context,
    )

    const firstInput = harness.generateTextInputs[0] as { messages: { role: string; content: unknown }[]; systemPrompt?: string }

    expect(result).toEqual({ success: true, summaries: ['Implemented stateless task.'] })
    expect(harness.toolCalls).not.toContain('getMemoryContext')
    expect(harness.toolCalls).not.toContain('updateMemory')
    expect(firstInput.systemPrompt).not.toContain('Memory Usage')
    expect(firstInput.systemPrompt).not.toContain('Project Instructions')
    expect(textParts(firstInput).join('\n')).not.toContain('<file_list')
  })

  test('stateless planned mode skips memory across planning and implementation', async () => {
    const harness = createHarness([
      jsonResponse({ plan: '1. Implement the requested change.', files: [] }),
      jsonResponse({ summary: 'Implemented stateless planned task.', bailReason: null }),
    ])

    const result = await codeWorkflow(
      {
        task: 'Implement through stateless planning.',
        interactive: false,
        skipFix: true,
        stateless: true,
        additionalTools: {},
      },
      harness.context,
    )

    expect(result).toEqual({ success: true, summaries: ['Implemented stateless planned task.'] })
    expect(harness.generateTextInputs).toHaveLength(2)
    expect(harness.toolCalls).not.toContain('getMemoryContext')
    expect(harness.toolCalls).not.toContain('updateMemory')
  })

  test('skipFix prevents the post-implementation fix phase', async () => {
    const harness = createHarness([jsonResponse({ summary: 'Implemented without fix.', bailReason: null })])

    await codeWorkflow(
      {
        task: 'Implement without running checks.',
        mode: 'direct',
        interactive: false,
        skipFix: true,
        fixCommand: 'cargo check --tests -p pallet-example',
        additionalTools: {},
      },
      harness.context,
    )

    expect(harness.infoMessages.join('\n')).not.toContain('Checking for errors')
    expect(harness.toolCalls).not.toContain('executeCommand')
  })

  test('does not mask implementation errors with a passing fix phase', async () => {
    const harness = createHarness([])
    const implementationError = {
      type: 'Error' as const,
      error: { message: 'implementation crashed' },
      messages: [],
    }
    const step = (async <T>(
      name: string,
      arg2: (() => Promise<T>) | { retry?: number },
      arg3?: (() => Promise<T>) | { retry?: number },
    ): Promise<T> => {
      if (name === 'implement') {
        return implementationError as never
      }

      const fn = typeof arg2 === 'function' ? arg2 : (arg3 as () => Promise<T>)
      return await fn()
    }) as StepFn
    const context = createContext<CliToolRegistry>(harness.context.tools, step, harness.context.logger)

    const result = await codeWorkflow(
      {
        task: 'Generate a Rust test.',
        mode: 'direct',
        interactive: false,
        additionalTools: {},
      },
      context,
    )

    expect(result).toEqual({ success: false, reason: 'implementation crashed', summaries: [] })
    expect(harness.executeCommandInputs).toEqual([])
  })

  test('direct mode passes fixCommand to the fix phase', async () => {
    const harness = createHarness([jsonResponse({ summary: 'Implemented with fix command.', bailReason: null })])

    const result = await codeWorkflow(
      {
        task: 'Generate a Rust test.',
        mode: 'direct',
        interactive: false,
        stateless: true,
        fixCommand: 'cargo check --tests -p pallet-example',
        additionalTools: {},
      },
      harness.context,
    )

    expect(result).toEqual({ success: true, summaries: ['Implemented with fix command.'] })
    expect(harness.executeCommandInputs).toContainEqual({
      command: 'cargo check --tests -p pallet-example',
      shell: true,
      pipe: true,
    })
  })

  test('falls back to configured check command when fixCommand is not provided', async () => {
    const harness = createHarness([jsonResponse({ summary: 'Implemented with configured fix.', bailReason: null })])
    const config: LoadedConfig = {
      scripts: {
        check: 'bun typecheck',
      },
    }

    await codeWorkflow(
      {
        task: 'Generate a Rust test.',
        mode: 'direct',
        interactive: false,
        stateless: true,
        config,
        additionalTools: {},
      },
      harness.context,
    )

    expect(harness.executeCommandInputs).toContainEqual({
      command: 'bun typecheck',
      shell: true,
      pipe: true,
    })
  })

  test('default mode still enters the planning path', async () => {
    const harness = createHarness([
      jsonResponse({ plan: '1. Modify the target file.', files: [] }),
      jsonResponse({ summary: 'Implemented planned task.', bailReason: null }),
    ])

    const result = await codeWorkflow(
      {
        task: 'Implement through the normal planned workflow.',
        interactive: false,
        skipFix: true,
        additionalTools: {},
      },
      harness.context,
    )

    expect(result).toEqual({ success: true, summaries: ['Implemented planned task.'] })
    expect(harness.generateTextInputs).toHaveLength(2)
    expect(harness.infoMessages.join('\n')).toContain('Phase 1: Creating implementation plan')
    expect(textParts(harness.generateTextInputs[1]).join('\n')).toContain('<plan>')
  })

  test('planned mode preserves configured rules in the planning context', async () => {
    const harness = createHarness([
      jsonResponse({ plan: '1. Update the existing helper. 2. Verify its empty-input behavior.', files: ['src/helper.ts'] }),
      jsonResponse({ summary: 'Implemented with configured context.', bailReason: null }),
    ])
    const config: LoadedConfig = {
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
      harness.context,
    )

    expect(result).toEqual({ success: true, summaries: ['Implemented with configured context.'] })
    expect(textParts(harness.generateTextInputs[0]).join('\n')).toContain('<rules>\nKeep the planner-specific contract.\n</rules>')
    expect(textParts(harness.generateTextInputs[1]).join('\n')).toContain(
      'Update the helper and preserve the existing empty-input behavior.',
    )
    for (const request of harness.generateTextInputs) {
      expect(formatModelRequest(request as AgentToolRegistry['generateText']['input'])).toMatchSnapshot()
    }
  })
})
