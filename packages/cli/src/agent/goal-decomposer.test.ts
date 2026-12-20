import { expect, test } from 'bun:test'
import { formatModelRequest, jsonModelRound } from '../test/workflow-fixtures'
import { TaskExecutor } from './executor'
import { GoalDecomposer } from './goal-decomposer'
import { createPlan } from './planner'
import { createAgentTestContext } from './test-fixtures'
import { Priority } from './types'

function fixture(responses: Record<string, unknown>[]) {
  const { context, tools } = createAgentTestContext('.')
  const memory = new Map<string, string>()
  tools.generateText.mockImplementation(async ({ messages }) => {
    const response = responses.shift()
    if (!response) throw new Error('Unexpected model request')
    return jsonModelRound(response, messages)
  })
  tools.executeCommand.mockImplementation(async (input) => ({
    stdout: !input.shell && input.args[0] === 'ls-files' ? 'packages/auth/src/login.ts\0package.json\0' : '',
    stderr: '',
    exitCode: 0,
  }))
  tools.readFile.mockImplementation(async ({ path }) =>
    path === 'package.json' ? '{"name":"demo","description":"Session validation fixture"}' : null,
  )
  tools.updateMemory.mockImplementation(async (input) => {
    if (input.topic !== undefined && 'content' in input) memory.set(input.topic, input.content)
  })
  return { context, requests: tools.generateText.mock.calls, memory }
}

const goalTask = (type: string, title = 'Implement login', dependencies: string[] = []) => ({
  title,
  type,
  description: 'Implement login with session validation',
  priority: 'high',
  complexity: 'low',
  estimatedTime: 10,
  files: ['src/login.ts'],
  dependencies,
})
const decomposition = (tasks: unknown[]) => ({
  requirements: ['Session validation'],
  highLevelPlan: 'Implement and verify session validation',
  tasks,
  risks: [],
})

for (const type of ['feature', 'bugfix']) {
  test(`${type} goals reach implementation with their description and file context even without configured checks`, async () => {
    const { context, requests, memory } = fixture([
      decomposition([goalTask(type)]),
      { plan: 'Implement the requested session validation.' },
      { summary: 'Implemented session validation.' },
    ])
    const result = await new GoalDecomposer(context).decompose('Add session validation')
    const task = result.tasks[0]
    expect(task.priority).toBe(Priority.HIGH)
    expect(task.files).toEqual(['src/login.ts'])
    expect(task.workflowInput).not.toHaveProperty('files')
    expect(task.workflowInput).not.toHaveProperty('error')
    const execution = await new TaskExecutor(context).execute(task)
    expect(execution).toEqual({ success: true, output: 'Implemented session validation.' })
    expect(requests).toHaveLength(3)
    expect(JSON.stringify(requests[1][0].messages)).toContain('Implement login with session validation')
    expect(JSON.stringify(requests[1][0].messages)).toContain('src/login.ts')
    expect(memory.get('implementation-summary')).toBe('Implemented session validation.')
  })
}

test('decomposed dependencies are accepted by the real planner and analysis remains a planning task', async () => {
  const { context, requests } = fixture([
    decomposition([goalTask('other', 'Analyze login'), goalTask('feature', 'Implement login', ['Analyze login'])]),
  ])
  const result = await new GoalDecomposer(context).decompose('Add session validation')
  const plan = createPlan(result.goal, result.tasks, context.logger)
  expect(plan.executionOrder).toEqual([[result.tasks[0].id], [result.tasks[1].id]])
  expect(plan.tasks[0].workflow).toBe('plan')
  expect(plan.tasks[1].workflow).toBe('code')
  expect(formatModelRequest(requests[0][0])).toMatchSnapshot()
})

test('goal decomposition validates actual model output instead of accepting incomplete tasks', async () => {
  const { context } = fixture(Array.from({ length: 3 }, () => decomposition([{ type: 'feature' }])))
  await expect(new GoalDecomposer(context).decompose('Add session validation')).rejects.toThrow('Structured output remained invalid')
})
