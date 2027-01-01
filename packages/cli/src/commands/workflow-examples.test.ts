import { expect, test } from 'bun:test'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeStepFn } from '@polka-codes/core'
import { z } from 'zod'
import { withWorkflowCli } from '../test/workflow-cli'
import { createWorkflowTestContext } from '../test/workflow-fixtures'
import { loadWorkflowFile } from '../workflows/dynamic-file'
import { executeWorkflow } from '../workflows/workflow-host'

const root = fileURLToPath(new URL('../../../../', import.meta.url))
const files = [
  'task-discovery.yml',
  'continuous-improvement.yml',
  'review-and-commit.yml',
  'planner.yml',
  'worker.yml',
  'agent-like-workflow.yml',
  'execute-plan.yml',
]
const payloadSchema = z.object({
  label: z.string(),
  input: z.record(z.string(), z.unknown()),
  extra: z.json(),
})
type Payload = z.infer<typeof payloadSchema>
type Scenario = { empty?: boolean; blocked?: boolean; failed?: boolean; invalid?: boolean; reviewIssues?: boolean }
function reply(file: string, { label, input, extra }: Payload, scenario: Scenario = {}): unknown {
  if (label === 'Discover') return { count: scenario.empty ? 0 : 1, descriptions: scenario.empty ? [] : ['Fix the test'] }
  if (label === 'Rediscover') return { count: 0, descriptions: [] }
  if (label === 'Check build' || label === 'Check tests') {
    return {
      failed: !scenario.empty && label === 'Check build',
      details: 'Controlled check result',
    }
  }
  if (label === 'Check changes') return { hasChanges: !scenario.empty }
  if (label === 'Review changes') return { hasCriticalOrMajorIssues: scenario.reviewIssues ?? false, details: 'Reviewed changes' }
  if (label === 'Create plan') {
    expect(input.task).toBe('Add user authentication')
    return '# Authentication\n- [ ] Add login'
  }
  if (label === 'Write plan') {
    expect(extra).toContain('Authentication')
    return 'plans/active/feature.md'
  }
  if (file === 'worker.yml') {
    if (label === 'Read plan' || label === 'Mark completed')
      return { hasIncompleteTasks: label === 'Read plan' && !scenario.empty, details: 'Plan tasks' }
    if (label === 'Validate') return { valid: !scenario.invalid, reason: scenario.invalid ? 'Invalid plan' : 'Valid plan' }
    if (label === 'Find next task') return { found: !scenario.blocked, description: 'Implement and verify the task' }
    if (label === 'Verify task') return { passed: !scenario.failed, details: scenario.failed ? 'Tests failed' : 'Tests passed' }
  }
  if (file === 'execute-plan.yml') {
    if (label === 'Read plan') return scenario.empty ? [] : ['Implement the task']
    if (label === 'Refresh plan') return []
    if (label === 'Execute task') return { completed: !scenario.failed, details: 'Execution result' }
  }
  return 'Done'
}

async function replay(file: string, scenario: Scenario = {}, input: Record<string, string | boolean> = {}) {
  const visited: string[] = []
  const loaded = await loadWorkflowFile(join(root, 'examples', file))
  const { context, tools } = createWorkflowTestContext()
  context.step = makeStepFn()
  tools.generateText.mockImplementation(async ({ messages, tools }) => {
    const message = messages.find((message) => message.role === 'user')
    if (!message || typeof message.content !== 'string') throw new Error('Expected step context')
    const payload = payloadSchema.parse(JSON.parse(message.content))
    visited.push(payload.label)
    if (visited.length > 60) throw new Error('Example failed to terminate')
    if (payload.label === 'Archive plan') expect(Object.keys(tools)).toContain('renameFile')
    return { requestMessages: messages, responseMessages: [{ role: 'assistant', content: JSON.stringify(reply(file, payload, scenario)) }] }
  })
  await executeWorkflow(loaded, input, { interactive: false, additionalTools: {} }, context)
  return visited
}

test('discovery and bounded improvement loops follow real structured state and terminate', async () => {
  expect(await replay('task-discovery.yml')).toEqual(['Discover', 'Fix', 'Rediscover', 'Summary'])
  expect(await replay('task-discovery.yml', { empty: true })).toEqual(['Discover', 'Summary'])
  const cycles = await replay('continuous-improvement.yml')
  expect(cycles.filter((id) => id === 'Check build')).toHaveLength(3)
  expect(cycles.filter((id) => id === 'Fix issues')).toHaveLength(3)
  expect((await replay('continuous-improvement.yml', { empty: true })).filter((id) => id === 'No issues')).toHaveLength(3)
  expect(cycles.at(-1)).toBe('Summary')
})

test('review examples commit only for an accepted review with changes and the commit option enabled', async () => {
  expect(await replay('review-and-commit.yml')).toContain('Create commit')
  for (const [scenario, input] of [
    [{ empty: true }, {}],
    [{ reviewIssues: true }, {}],
    [{}, { commitOnSuccess: false }],
  ] satisfies [Scenario, Record<string, boolean>][]) {
    expect(await replay('review-and-commit.yml', scenario, input)).not.toContain('Create commit')
  }
})

test('worker archives only verified complete plans and preserves failed, blocked, or invalid plans', async () => {
  const success = await replay('worker.yml', {}, { task: 'plans/active/feature.md' })
  expect(success).toContain('Do commit')
  expect(success).toContain('Archive plan')
  const noCommit = await replay('worker.yml', {}, { task: 'plans/active/feature.md', autoCommit: false })
  expect(noCommit).not.toContain('Do commit')
  expect(noCommit).toContain('Archive plan')
  for (const scenario of [{ failed: true }, { blocked: true }, { invalid: true }]) {
    const visited = await replay('worker.yml', scenario, { task: 'plans/active/feature.md' })
    expect(visited).not.toContain('Archive plan')
    expect(visited).not.toContain('Do commit')
    expect(visited).toContain('Report incomplete')
  }
})

test('agent examples handle issue-free passes, completed plans, and unsuccessful tasks', async () => {
  expect(await replay('agent-like-workflow.yml', {})).toContain('Fix')
  expect(await replay('agent-like-workflow.yml', { empty: true })).toEqual(['Discover', 'No issues', 'Summary'])
  expect(await replay('execute-plan.yml', {}, { task: 'plan.md' })).toEqual(['Read plan', 'Execute task', 'Refresh plan', 'Summary'])
  expect(await replay('execute-plan.yml', { empty: true }, { task: 'plan.md' })).toEqual(['Read plan', 'Summary'])
  expect(await replay('execute-plan.yml', { failed: true }, { task: 'plan.md' })).toEqual(['Read plan', 'Execute task', 'Summary'])
})

test('every documented example command runs through the real CLI with controlled model responses', async () => {
  let activeFile = ''
  let steps: string[] = []
  await withWorkflowCli(
    async ({ dir, run }) => {
      await mkdir(join(dir, 'examples'))
      let commands = 0
      for (const file of files) {
        const content = await readFile(join(root, 'examples', file), 'utf8')
        await writeFile(join(dir, 'examples', file), content)
        for (const command of content.matchAll(/^# Usage: polka (.+)$/gm)) {
          const args = [...command[1].matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2])
          activeFile = file
          steps = []
          const { code, output } = await run(args)
          expect(code, output).toBe(0)
          expect(output).not.toContain('Workflow failed')
          expect(steps.at(-1)).toBe('Summary')
          commands++
        }
      }
      expect(commands).toBe(7)
    },
    ({ messages }) => {
      const message = messages.find((message) => message.role === 'user')
      if (typeof message?.content !== 'string') throw new Error('Expected a workflow step request')
      const payload = payloadSchema.parse(JSON.parse(message.content))
      steps.push(payload.label)
      if (steps.length > 60) throw new Error('Example failed to terminate')
      return JSON.stringify(reply(activeFile, payload))
    },
  )
}, 30000)

test('collaborative review selects distinct models in order and synthesizes once on the command model', () =>
  withWorkflowCli(
    async ({ dir, file, run, requests }) => {
      await writeFile(file, await readFile(join(root, 'examples/collaborative-review.yml')))
      const diff = 'diff --git a/main.ts b/main.ts\n+const value = 1'
      const args = ['workflow', '-f', file, diff]
      const missing = await run(args)
      expect(missing.code).not.toBe(0)
      expect(missing.output).toContain('modelTiers.advanced')
      expect(requests).toHaveLength(0)
      await appendFile(
        join(dir, '.polkacodes.yml'),
        'budget: 0\nmodelTiers:\n  advanced: [{model: a}, {provider: openai-compatible, model: a}, {model: b}, {model: c}, {model: d}]\n',
      )
      const result = await run(args)
      expect(result.code, result.output).toBe(0)
      expect(requests.map((r) => r.model)).toEqual(['a', 'b', 'c', 'test'])
      for (const { messages } of requests) {
        const content = messages.find((m) => m.role === 'user')?.content
        expect(content).toContain('diff --git')
        expect(content).toContain('+const value = 1')
      }
      expect(JSON.stringify(requests.slice(0, 3))).not.toContain('report-')
      expect(requests[3].messages.find((m) => m.role === 'user')?.content).toContain('"reviews":["report-a","report-b","report-c"]')
      expect(result.output).toContain('report-test')
    },
    ({ model }) => `report-${model}`,
  ))

test('review failure and shared usage limits stop synthesis', () =>
  withWorkflowCli(
    async ({ dir, file, run, requests }) => {
      await writeFile(file, await readFile(join(root, 'examples/collaborative-review.yml')))
      await appendFile(join(dir, '.polkacodes.yml'), 'budget: 0\nmodelTiers:\n  advanced: [{model: a}, {model: b}]\n')
      const args = ['workflow', '-f', file, 'diff']
      const limited = await run(['--max-messages', '1', ...args])
      expect(limited.code).not.toBe(0)
      expect(limited.output).toContain('usage limit')
      expect(requests.map((r) => r.model)).toEqual(['a'])
      requests.length = 0
      const failed = await run(args)
      expect(failed.code).not.toBe(0)
      expect(requests.map((r) => r.model)).toEqual(['a', 'b'])
    },
    ({ model }) => (model === 'b' ? new Response('Review failed', { status: 400 }) : 'OK'),
  ))
