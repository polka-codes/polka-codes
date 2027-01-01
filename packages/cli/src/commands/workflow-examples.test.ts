import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeStepFn } from '@polka-codes/core'
import { z } from 'zod'
import { createWorkflowTestContext } from '../test/workflow-fixtures'
import { loadWorkflowFile } from '../workflows/dynamic-file'
import { executeWorkflow } from '../workflows/workflow-host'

const root = fileURLToPath(new URL('../../../../', import.meta.url))
const cli = join(root, 'packages/cli/src/bin.ts')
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
  const dir = await mkdtemp(join(tmpdir(), 'workflow-examples-'))
  let activeFile = ''
  let steps: string[] = []
  const requestSchema = z.object({ messages: z.array(z.object({ role: z.string(), content: z.string() })) })
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const body = requestSchema.parse(await request.json())
      const message = body.messages.find((message) => message.role === 'user')
      if (!message) throw new Error('Expected a workflow step request')
      const payload = payloadSchema.parse(JSON.parse(message.content))
      steps.push(payload.label)
      if (steps.length > 60) throw new Error('Example failed to terminate')
      const chunk = {
        id: 'test',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'test',
        choices: [{ index: 0, delta: { role: 'assistant', content: JSON.stringify(reply(activeFile, payload)) }, finish_reason: null }],
      }
      const end = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  })
  try {
    await mkdir(join(dir, '.config/polkacodes'), { recursive: true })
    await mkdir(join(dir, 'examples'))
    await writeFile(
      join(dir, '.config/polkacodes/config.yml'),
      'prices:\n  OpenAI Compatible:\n    test: { inputPrice: 0, outputPrice: 0 }\nmemory:\n  enabled: false\n',
    )
    await writeFile(
      join(dir, '.polkacodes.yml'),
      `defaultProvider: openai-compatible\ndefaultModel: test\nretryCount: 0\nproviders:\n  openai-compatible:\n    apiKey: test\n    baseUrl: http://127.0.0.1:${server.port}/v1\n`,
    )
    let commands = 0
    for (const file of files) {
      const content = await readFile(join(root, 'examples', file), 'utf8')
      await writeFile(join(dir, 'examples', file), content)
      for (const command of content.matchAll(/^# Usage: polka (.+)$/gm)) {
        const args = [...command[1].matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2])
        activeFile = file
        steps = []
        const child = Bun.spawn([process.execPath, cli, ...args, '--yes'], {
          cwd: dir,
          env: { ...process.env, HOME: dir },
          stdout: 'pipe',
          stderr: 'pipe',
        })
        const [code, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ])
        expect({ file, code, failed: (stdout + stderr).includes('Workflow failed') }).toEqual({ file, code: 0, failed: false })
        expect(steps.at(-1)).toBe('Summary')
        commands++
      }
    }
    expect(commands).toBe(7)
  } finally {
    server.stop(true)
    await rm(dir, { recursive: true, force: true })
  }
}, 30000)
