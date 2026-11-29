import { afterEach, describe, expect, mock, test } from 'bun:test'
import { type AgentToolRegistry, makeStepFn } from '@polka-codes/core'
import { UserCancelledError } from '../errors'
import { createAgentModelRound, createWorkflowTestContext, formatModelRequest } from '../test/workflow-fixtures'
import type { CliToolRegistry } from './../workflow-tools'
import { planWorkflow } from './plan.workflow'
import { createTestProxy, type ExpectedToolCall } from './testing/helper'

describe('planWorkflow', () => {
  let assert: () => void

  afterEach(() => {
    assert?.()
    mock.restore()
  })

  test('saves the generated plan at the requested project-relative path', async () => {
    const task = 'Create a new component'
    const generatedPlan = '1. Create the component file.'
    const savePath = '.plans/test.md'

    const {
      context,
      assert: proxyAssert,
      logger,
    } = createTestProxy([
      {
        toolName: 'generateText',
        args: expect.anything(),
        returnValue: createAgentModelRound([
          {
            role: 'assistant',
            content: JSON.stringify({ plan: generatedPlan }),
          },
        ]),
      },
      {
        toolName: 'updateMemory',
        args: expect.anything(),
        returnValue: undefined,
      },
      {
        toolName: 'select',
        args: {
          message: 'What do you want to do?',
          choices: expect.anything(),
        },
        returnValue: 'save',
      },
      {
        toolName: 'input',
        args: {
          message: 'Project-relative path for the plan',
          default: expect.any(String),
        },
        returnValue: savePath,
      },
      {
        toolName: 'writeToFile',
        args: { path: savePath, content: generatedPlan },
        returnValue: undefined,
      },
    ])
    assert = proxyAssert

    const result = await planWorkflow({ task, mode: 'interactive', interactive: true, additionalTools: {} }, context)

    expect(result.plan).toBe(generatedPlan)
    expect(logger.info).toHaveBeenCalledWith(`Plan saved to ${savePath}`)
  })

  test('should handle user feedback and regenerate plan', async () => {
    const task = 'Create a new component'
    const initialPlan = '1. Create the component file.'
    const feedback = 'Add a test file.'
    const regeneratedPlan = '1. Create the component file.\n2. Create a test file.'

    const {
      context,
      assert: proxyAssert,
      logger,
    } = createTestProxy([
      {
        toolName: 'generateText',
        args: expect.anything(),
        returnValue: createAgentModelRound([
          {
            role: 'assistant',
            content: `\`\`\`json
${JSON.stringify({ plan: initialPlan })}
\`\`\``,
          },
        ]),
      },
      {
        toolName: 'updateMemory',
        args: expect.anything(),
        returnValue: undefined,
      },
      {
        toolName: 'select',
        args: {
          message: 'What do you want to do?',
          choices: expect.anything(),
        },
        returnValue: 'feedback',
      },
      {
        toolName: 'input',
        args: {
          message: 'What changes do you want to make?',
        },
        returnValue: feedback,
      },
      {
        toolName: 'generateText',
        args: expect.anything(),
        returnValue: createAgentModelRound([
          {
            role: 'assistant',
            content: `\`\`\`json
${JSON.stringify({ plan: regeneratedPlan })}
\`\`\``,
          },
        ]),
      },
      {
        toolName: 'updateMemory',
        args: expect.anything(),
        returnValue: undefined,
      },
      {
        toolName: 'select',
        args: {
          message: 'What do you want to do?',
          choices: expect.anything(),
        },
        returnValue: 'save',
      },
      {
        toolName: 'input',
        args: expect.anything(),
        returnValue: '.plans/test.md',
      },
      {
        toolName: 'writeToFile',
        args: expect.anything(),
        returnValue: undefined,
      },
    ])
    assert = proxyAssert

    const result = await planWorkflow({ task, mode: 'interactive', interactive: true, additionalTools: {} }, context)

    expect(result.plan).toBe(regeneratedPlan)
    expect(logger.info).toHaveBeenCalledWith('Plan saved to .plans/test.md')
  })

  test('should exit the workflow', async () => {
    const task = 'Create a new component'
    const generatedPlan = '1. Create the component file.'

    const { context, assert: proxyAssert } = createTestProxy([
      {
        toolName: 'generateText',
        args: expect.anything(),
        returnValue: createAgentModelRound([
          {
            role: 'assistant',
            content: `\`\`\`json
${JSON.stringify({ plan: generatedPlan })}
\`\`\``,
          },
        ]),
      },
      {
        toolName: 'updateMemory',
        args: expect.anything(),
        returnValue: undefined,
      },
      {
        toolName: 'select',
        args: {
          message: 'What do you want to do?',
          choices: expect.anything(),
        },
        returnValue: 'exit',
      },
    ])
    assert = proxyAssert

    const result = await planWorkflow({ task, mode: 'interactive', interactive: true, additionalTools: {} }, context)
    expect(result.plan).toBe(generatedPlan)
  })

  test('should run in non-interactive mode', async () => {
    const task = 'Create a new component'
    const generatedPlan = '1. Create the component file.'

    const { context, assert: proxyAssert } = createTestProxy([
      {
        toolName: 'generateText',
        args: expect.any(Object),
        returnValue: createAgentModelRound([
          {
            role: 'assistant',
            content: `\`\`\`json
${JSON.stringify({ plan: generatedPlan })}
\`\`\``,
          },
        ]),
      },
      {
        toolName: 'updateMemory',
        args: expect.anything(),
        returnValue: undefined,
      },
    ])
    assert = proxyAssert

    const result = await planWorkflow({ task, mode: 'noninteractive', interactive: false, additionalTools: {} }, context)

    expect(result.plan).toBe(generatedPlan)
  })

  test('returns the reason when no plan is needed', async () => {
    const reason = 'The requested change is already implemented.'
    const { context, assert: proxyAssert } = createTestProxy([
      {
        toolName: 'generateText',
        args: expect.anything(),
        returnValue: createAgentModelRound([
          {
            role: 'assistant',
            content: JSON.stringify({ reason }),
          },
        ]),
      },
    ])
    assert = proxyAssert

    const result = await planWorkflow(
      { task: 'Plan an already completed change', mode: 'noninteractive', interactive: false, additionalTools: {} },
      context,
    )

    expect(result).toEqual({ plan: '', files: [], reason })
  })

  test('should run in confirm mode and be accepted', async () => {
    const task = 'Create a new component'
    const generatedPlan = '1. Create the component file.'

    const { context, assert: proxyAssert } = createTestProxy([
      {
        toolName: 'generateText',
        args: expect.any(Object),
        returnValue: createAgentModelRound([
          {
            role: 'assistant',
            content: `\`\`\`json
${JSON.stringify({ plan: generatedPlan })}
\`\`\``,
          },
        ]),
      },
      {
        toolName: 'updateMemory',
        args: expect.anything(),
        returnValue: undefined,
      },
      {
        toolName: 'input',
        args: {
          message: 'Do you approve this plan and want to proceed with implementation? (leave blank to approve, or enter feedback)',
        },
        returnValue: '',
      },
    ])
    assert = proxyAssert

    const result = await planWorkflow({ task, mode: 'confirm', interactive: true, additionalTools: {} }, context)

    expect(result.plan).toBe(generatedPlan)
  })

  test('should run in confirm mode and be rejected', async () => {
    const task = 'Create a new component'
    const generatedPlan = '1. Create the component file.'

    const { context, assert: proxyAssert } = createTestProxy([
      {
        toolName: 'generateText',
        args: expect.any(Object),
        returnValue: createAgentModelRound([
          {
            role: 'assistant',
            content: `\`\`\`json
${JSON.stringify({ plan: generatedPlan })}
\`\`\``,
          },
        ]),
      },
      {
        toolName: 'updateMemory',
        args: expect.anything(),
        returnValue: undefined,
      },
      {
        toolName: 'input',
        args: {
          message: 'Do you approve this plan and want to proceed with implementation? (leave blank to approve, or enter feedback)',
        },
        returnValue: new UserCancelledError(),
        isError: true,
      },
    ])
    assert = proxyAssert

    await expect(planWorkflow({ task, mode: 'confirm', interactive: true, additionalTools: {} }, context)).rejects.toThrow(
      UserCancelledError,
    )
  })

  test('should handle agent asking a question', async () => {
    const task = 'Create a new component'
    const question = 'What is the name of the component?'
    const answer = 'MyComponent'
    const generatedPlan = `1. Create ${answer}`

    const { context, assert: proxyAssert } = createTestProxy([
      {
        toolName: 'generateText',
        args: expect.any(Object),
        returnValue: createAgentModelRound([
          {
            role: 'assistant',
            content: `${JSON.stringify({ question: { question } })}`,
          },
        ]),
      },
      {
        toolName: 'input',
        args: { message: question, default: undefined },
        returnValue: answer,
      },
      {
        toolName: 'generateText',
        args: expect.any(Object),
        returnValue: createAgentModelRound([
          {
            role: 'assistant',
            content: `\`\`\`json
${JSON.stringify({ plan: generatedPlan })}
\`\`\``,
          },
        ]),
      },
      {
        toolName: 'updateMemory',
        args: expect.anything(),
        returnValue: undefined,
      },
      {
        toolName: 'select',
        args: {
          message: 'What do you want to do?',
          choices: expect.anything(),
        },
        returnValue: 'exit',
      },
    ])
    assert = proxyAssert

    const result = await planWorkflow({ task, mode: 'interactive', interactive: true, additionalTools: {} }, context)

    expect(result.plan).toBe(generatedPlan)
  })

  test('should regenerate the plan', async () => {
    const task = 'Create a new component'
    const initialPlan = '1. Create the component file.'
    const regeneratedPlan = '1. Create a better component file.'

    const { context, assert: proxyAssert } = createTestProxy([
      {
        toolName: 'generateText',
        args: expect.anything(),
        returnValue: createAgentModelRound([
          {
            role: 'assistant',
            content: `\`\`\`json
${JSON.stringify({ plan: initialPlan })}
\`\`\``,
          },
        ]),
      },
      {
        toolName: 'updateMemory',
        args: expect.anything(),
        returnValue: undefined,
      },
      {
        toolName: 'select',
        args: {
          message: 'What do you want to do?',
          choices: expect.anything(),
        },
        returnValue: 'regenerate',
      },
      {
        toolName: 'generateText',
        args: expect.anything(),
        returnValue: createAgentModelRound([
          {
            role: 'assistant',
            content: `\`\`\`json
${JSON.stringify({ plan: regeneratedPlan })}
\`\`\``,
          },
        ]),
      },
      {
        toolName: 'updateMemory',
        args: expect.anything(),
        returnValue: undefined,
      },
      {
        toolName: 'select',
        args: {
          message: 'What do you want to do?',
          choices: expect.anything(),
        },
        returnValue: 'exit',
      },
    ])
    assert = proxyAssert

    const result = await planWorkflow({ task, mode: 'interactive', interactive: true, additionalTools: {} }, context)

    expect(result.plan).toBe(regeneratedPlan)
  })

  test('should return a plan with files', async () => {
    const task = 'Create a new component'
    const generatedPlan = {
      plan: '1. Create the component file.',
      files: ['src/index.ts'],
    }
    const fileContent = 'export {}'

    const expectedCalls: ExpectedToolCall<keyof CliToolRegistry>[] = [
      {
        toolName: 'generateText',
        args: expect.anything(),
        returnValue: createAgentModelRound([
          {
            role: 'assistant',
            content: `\`\`\`json
${JSON.stringify(generatedPlan)}
\`\`\``,
          },
        ]),
      },
      {
        toolName: 'readFile',
        args: { path: 'src/index.ts' },
        returnValue: fileContent,
      },
      {
        toolName: 'updateMemory',
        args: expect.anything(),
        returnValue: undefined,
      },
    ]

    const { context, assert: proxyAssert } = createTestProxy(expectedCalls)
    assert = proxyAssert

    const result = await planWorkflow({ task, mode: 'noninteractive', interactive: false, additionalTools: {} }, context)

    expect(result.plan).toBe(generatedPlan.plan)
    // Verify files structure
    expect(result.files).toBeDefined()
    expect(result.files).toBeInstanceOf(Array)
    expect(result.files).toHaveLength(1)
    expect(result.files[0]).toEqual({
      path: 'src/index.ts',
      content: fileContent,
    })
  })
})

test('retains the original planning context and only one output contract when a user clarifies the task', async () => {
  const { context, tools } = createWorkflowTestContext()
  tools.generateText
    .mockImplementationOnce(({ messages }: AgentToolRegistry['generateText']['input']) =>
      createAgentModelRound(
        [{ role: 'assistant', content: '{"question":{"question":"Which output format should be the default?"}}' }],
        messages,
      ),
    )
    .mockResolvedValueOnce(
      createAgentModelRound([{ role: 'assistant', content: '{"plan":"Keep text by default and add the JSON flag."}' }]),
    )
  tools.input.mockResolvedValueOnce('Keep plain text.').mockResolvedValueOnce('')
  tools.getMemoryContext.mockResolvedValue('<memory topic=":default:">The CLI supports piped output.</memory>')

  const input = {
    task: 'Add a JSON flag to the export command.',
    fileContent: '1. Inspect the export command.',
    mode: 'confirm' as const,
    interactive: true,
    additionalTools: {},
    config: { loadRules: { 'AGENTS.md': false, 'CLAUDE.md': false }, rules: 'Preserve the existing stdout contract.' },
  }
  const cachedContext = { ...context, step: makeStepFn() }
  const result = await planWorkflow(input, cachedContext)

  expect(result.plan).toBe('Keep text by default and add the JSON flag.')
  const request = tools.generateText.mock.calls[1][0]
  expect(request.systemPrompt.split('<output_contract>')).toHaveLength(2)
  expect(JSON.stringify(request.messages)).toContain('Add a JSON flag to the export command.')
  expect(formatModelRequest(request)).toMatchSnapshot()
  expect(await planWorkflow(input, cachedContext)).toEqual(result)
  expect(tools.generateText).toHaveBeenCalledTimes(2)
  expect(tools.input).toHaveBeenCalledTimes(2)
  expect(tools.updateMemory).toHaveBeenCalledTimes(1)
})

test('noninteractive planning repairs a question-only response without prompting', async () => {
  const { context, tools } = createWorkflowTestContext()
  tools.generateText
    .mockImplementationOnce(({ messages }: AgentToolRegistry['generateText']['input']) =>
      createAgentModelRound([{ role: 'assistant', content: '{"question":{"question":"Which export format?"}}' }], messages),
    )
    .mockResolvedValueOnce(
      createAgentModelRound([{ role: 'assistant', content: '{"reason":"The required export format is unspecified."}' }]),
    )

  const result = await planWorkflow(
    {
      task: 'Add the required export format.',
      interactive: false,
      stateless: true,
      additionalTools: {},
    },
    context,
  )

  expect(result.reason).toBe('The required export format is unspecified.')
  expect(tools.input).not.toHaveBeenCalled()
  expect(formatModelRequest(tools.generateText.mock.calls[1][0])).toMatchSnapshot()
})
