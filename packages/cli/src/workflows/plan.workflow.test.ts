import { describe, expect, test } from 'bun:test'
import { makeStepFn } from '@polka-codes/core'
import { UserCancelledError } from '../errors'
import { createWorkflowTestContext, formatModelRequest, jsonModelRound } from '../test/workflow-fixtures'
import { planWorkflow } from './plan.workflow'

describe('planWorkflow', () => {
  const input = { task: 'Create a new component', interactive: true, additionalTools: {} }
  const plan = '1. Create the component file.'

  test('saves the generated plan at the requested project-relative path', async () => {
    const { context, tools, logger } = createWorkflowTestContext()
    const path = '.plans/test.md'
    tools.generateText.mockResolvedValue(jsonModelRound({ plan }))
    tools.select.mockResolvedValue('save')
    tools.input.mockResolvedValue(path)

    expect(await planWorkflow(input, context)).toEqual({ plan, files: [] })
    expect(tools.select).toHaveBeenCalledWith({ message: 'What do you want to do?', choices: expect.anything() })
    expect(tools.input).toHaveBeenCalledWith({ message: 'Project-relative path for the plan', default: expect.any(String) })
    expect(tools.writeToFile).toHaveBeenCalledWith({ path, content: plan })
    expect(logger.info).toHaveBeenCalledWith(`Plan saved to ${path}`)
  })

  test('feeds the requested changes into the next iteration and saves only the revised plan', async () => {
    const { context, tools } = createWorkflowTestContext()
    const feedback = 'Add a test file.'
    const revised = `${plan}\n2. Add a test file.`
    tools.generateText.mockResolvedValueOnce(jsonModelRound({ plan })).mockResolvedValueOnce(jsonModelRound({ plan: revised }))
    tools.select.mockResolvedValueOnce('feedback').mockResolvedValueOnce('save')
    tools.input.mockResolvedValueOnce(feedback).mockResolvedValueOnce('.plans/test.md')

    expect((await planWorkflow(input, context)).plan).toBe(revised)
    expect(tools.input).toHaveBeenCalledWith({ message: 'What changes do you want to make?' })
    expect(formatModelRequest(tools.generateText.mock.calls[1][0])).toContain(feedback)
    expect(tools.updateMemory).toHaveBeenCalledTimes(2)
    expect(tools.writeToFile).toHaveBeenCalledTimes(1)
    expect(tools.writeToFile).toHaveBeenCalledWith({ path: '.plans/test.md', content: revised })
  })

  test('exiting keeps the draft without writing a file', async () => {
    const { context, tools } = createWorkflowTestContext()
    tools.generateText.mockResolvedValue(jsonModelRound({ plan }))
    tools.select.mockResolvedValue('exit')

    expect((await planWorkflow(input, context)).plan).toBe(plan)
    expect(tools.writeToFile).not.toHaveBeenCalled()
    expect(tools.input).not.toHaveBeenCalled()
  })

  test('noninteractive planning reads the requested files without prompting', async () => {
    const { context, tools } = createWorkflowTestContext()
    const path = 'src/index.ts'
    const content = 'export {}'
    tools.generateText.mockResolvedValue(jsonModelRound({ plan, files: [path] }))
    tools.readFile.mockResolvedValue(content)

    const result = await planWorkflow({ ...input, interactive: false }, context)

    expect(result).toEqual({ plan, files: [{ path, content }] })
    expect(tools.readFile).toHaveBeenCalledWith({ path })
    expect(tools.updateMemory).toHaveBeenCalledWith({ operation: 'replace', topic: 'plan:create-a-new-component', content: plan })
    expect(tools.input).not.toHaveBeenCalled()
    expect(tools.select).not.toHaveBeenCalled()
  })

  test('returns the reason without saving when no plan is needed', async () => {
    const { context, tools } = createWorkflowTestContext()
    const reason = 'The requested change is already implemented.'
    tools.generateText.mockResolvedValue(jsonModelRound({ reason }))

    expect(await planWorkflow({ ...input, interactive: false }, context)).toEqual({ plan: '', files: [], reason })
    expect(tools.updateMemory).not.toHaveBeenCalled()
  })

  test('a blank confirmation accepts the current draft', async () => {
    const { context, tools } = createWorkflowTestContext()
    tools.generateText.mockResolvedValue(jsonModelRound({ plan }))
    tools.input.mockResolvedValue('')

    expect((await planWorkflow({ ...input, mode: 'confirm' }, context)).plan).toBe(plan)
    expect(tools.input).toHaveBeenCalledWith({
      message: 'Do you approve this plan and want to proceed with implementation? (leave blank to approve, or enter feedback)',
    })
    expect(tools.select).not.toHaveBeenCalled()
  })

  test('propagates cancellation at confirmation', async () => {
    const { context, tools } = createWorkflowTestContext()
    tools.generateText.mockResolvedValue(jsonModelRound({ plan }))
    tools.input.mockRejectedValue(new UserCancelledError())

    await expect(planWorkflow({ ...input, mode: 'confirm' }, context)).rejects.toThrow(UserCancelledError)
    expect(tools.generateText).toHaveBeenCalledTimes(1)
  })

  test('passes the answer to a clarification back to the planner', async () => {
    const { context, tools } = createWorkflowTestContext()
    const question = 'What is the name of the component?'
    const answer = 'MyComponent'
    tools.generateText.mockResolvedValueOnce(jsonModelRound({ question: { question } })).mockResolvedValueOnce(jsonModelRound({ plan }))
    tools.input.mockResolvedValueOnce(answer)
    tools.select.mockResolvedValue('exit')

    expect((await planWorkflow(input, context)).plan).toBe(plan)
    expect(tools.input).toHaveBeenCalledWith({ message: question, default: undefined })
    expect(formatModelRequest(tools.generateText.mock.calls[1][0])).toContain(answer)
    expect(tools.updateMemory).toHaveBeenCalledTimes(1)
  })

  test('regenerating a plan keeps the supplied draft and starts a fresh conversation', async () => {
    const { context, tools } = createWorkflowTestContext()
    tools.generateText
      .mockResolvedValueOnce(jsonModelRound({ plan: 'Use CSV for exports.' }))
      .mockResolvedValueOnce(jsonModelRound({ plan: 'Keep the JSON export and verify it.' }))
    tools.select.mockResolvedValueOnce('regenerate').mockResolvedValueOnce('exit')

    const result = await planWorkflow(
      {
        task: 'Improve the supplied export plan.',
        fileContent: 'Keep JSON as the default export.',
        interactive: true,
        stateless: true,
        additionalTools: {},
      },
      context,
    )

    expect(result.plan).toBe('Keep the JSON export and verify it.')
    expect(tools.generateText).toHaveBeenCalledTimes(2)
    expect(tools.generateText.mock.calls[1][0].messages).toEqual(tools.generateText.mock.calls[0][0].messages)
    expect(formatModelRequest(tools.generateText.mock.calls[1][0])).toMatchSnapshot()
  })
})

test('retains the original planning context and only one output contract when a user clarifies the task', async () => {
  const { context, tools } = createWorkflowTestContext()
  tools.generateText
    .mockImplementationOnce(async ({ messages }) =>
      jsonModelRound({ question: { question: 'Which output format should be the default?' } }, messages),
    )
    .mockResolvedValueOnce(jsonModelRound({ plan: 'Keep text by default and add the JSON flag.' }))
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
  expect(request.systemPrompt?.split('<output_contract>')).toHaveLength(2)
  expect(JSON.stringify(request.messages)).toContain('Add a JSON flag to the export command.')
  expect(formatModelRequest(request)).toMatchSnapshot()
  expect(await planWorkflow(input, cachedContext)).toEqual(result)
  expect(tools.generateText).toHaveBeenCalledTimes(2)
  expect(tools.input).toHaveBeenCalledTimes(2)
  expect(tools.getMemoryContext).toHaveBeenCalledTimes(1)
  expect(tools.updateMemory).toHaveBeenCalledTimes(1)
})

test('noninteractive planning repairs a question-only response without prompting', async () => {
  const { context, tools } = createWorkflowTestContext()
  tools.generateText
    .mockImplementationOnce(async ({ messages }) => jsonModelRound({ question: { question: 'Which export format?' } }, messages))
    .mockResolvedValueOnce(jsonModelRound({ reason: 'The required export format is unspecified.' }))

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
