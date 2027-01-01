import { expect, test } from 'bun:test'
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCli, withWorkflowCli } from '../test/workflow-cli'

for (const scenario of [
  { name: 'missing file option', content: undefined, args: [], error: 'required option' },
  { name: 'unreadable file', content: undefined, args: ['--file', 'workflow.yml'], error: 'Error reading file' },
  { name: 'malformed YAML', content: 'steps: [', args: ['-f', 'workflow.yml'], error: 'Failed to parse workflow' },
  { name: 'invalid schema', content: 'name: main\nsteps: invalid', args: ['-f', 'workflow.yml'], error: 'Failed to parse workflow' },
  {
    name: 'missing input',
    content: 'name: main\ninput: { task: string }\nprompt: Inspect',
    args: ['-f', 'workflow.yml'],
    error: 'Invalid input for main',
  },
  { name: 'missing child', content: 'name: main\nsteps: [repo/child]', args: ['-f', 'workflow.yml'], error: 'child.yml' },
  {
    name: 'unsupported script',
    content: 'name: main\nsteps: [{script: return 1}]',
    args: ['-f', 'workflow.yml'],
    error: 'does not support script',
  },
  {
    name: 'unsupported expression',
    content: 'name: main\nsteps: [{prompt: Inspect, if: $input.fn()}]',
    args: ['-f', 'workflow.yml'],
    error: 'Unsupported CLI expression',
  },
  {
    name: 'read-only mutation',
    content: 'name: main\npermissions: [readonly]\nsteps: [{tool: writeToFile}]',
    args: ['-f', 'workflow.yml'],
    error: 'unavailable in read-only',
  },
]) {
  test(`workflow CLI exits with a failure for ${scenario.name}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'workflow-invalid-'))
    try {
      if (scenario.content !== undefined) await writeFile(join(dir, 'workflow.yml'), scenario.content)
      const { code, output } = await runCli(dir, ['workflow', ...scenario.args])
      expect(output).toContain(scenario.error)
      expect(code).not.toBe(0)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
}

test('prompts can only invoke tools granted to the step', async () => {
  const calls = [
    { name: 'readFile', arguments: JSON.stringify({ path: 'input.txt' }) },
    { name: 'executeCommand', arguments: JSON.stringify({ command: 'printf command-output > executed.txt' }) },
    { name: 'writeToFile', arguments: JSON.stringify({ path: 'forbidden.txt', content: 'forbidden' }) },
  ]
  await withWorkflowCli(
    async ({ dir, file, run, requests }) => {
      await writeFile(join(dir, 'input.txt'), 'unique-file-content')
      await writeFile(
        file,
        'name: main\ntools: [readFile, executeCommand, writeToFile]\nsteps: [{prompt: Inspect, tools: [readFile, executeCommand]}]',
      )
      const result = await run()
      expect(result.code, result.output).toBe(0)
      expect(requests[0].tools.map((tool) => tool.function.name).sort()).toEqual(['executeCommand', 'readFile'])
      expect(await readFile(join(dir, 'executed.txt'), 'utf8')).toBe('command-output')
      expect(JSON.stringify(requests.at(-1)?.messages)).toContain('unique-file-content')
      expect(await Bun.file(join(dir, 'forbidden.txt')).exists()).toBe(false)
      expect(JSON.stringify(requests.at(-1)?.messages)).toContain('writeToFile')
    },
    (_, index) => (index === 0 ? calls : 'Finished'),
  )
})

test('scripts and CLI arguments pass the selected task to nested workflows', () =>
  withWorkflowCli(async ({ dir, file, run, requests }) => {
    await appendFile(
      join(dir, '.polkacodes.yml'),
      'scripts:\n  inspect:\n    workflow: workflow.yml\n    input:\n      task: Configured inspection goal\n',
    )
    await writeFile(file, 'name: main\ninput: {task: string}\nsteps: [{repo/inspect: $input}]\nreturn: $')
    await writeFile(join(dir, 'inspect.yml'), 'name: inspect\ninput: {task: string}\nprompt: Report the goal')
    expect((await run(['run', 'inspect'])).code).toBe(0)
    expect(JSON.stringify(requests.at(-1)?.messages)).toContain('Configured inspection goal')
    expect((await run(['run', 'inspect', '--', 'Replacement goal'])).code).toBe(0)
    expect(JSON.stringify(requests.at(-1)?.messages)).toContain('Replacement goal')
    expect((await run(['workflow', '--file', file, 'Explicit workflow goal'])).code).toBe(0)
    expect(JSON.stringify(requests.at(-1)?.messages)).toContain('Explicit workflow goal')
    expect(JSON.stringify(requests)).not.toContain('fixture-provider-key')
  }))

test('direct tools return data, reject unknown names before execution and stop on failure', () =>
  withWorkflowCli(async ({ dir, file, run, requests }) => {
    await writeFile(join(dir, 'input.txt'), 'unique-file-content')
    await writeFile(file, 'name: main\nsteps:\n  - prompt: Inspect\n  - tool: writeFile\n    if: false')
    const invalid = await run()
    expect(invalid.code).not.toBe(0)
    expect(invalid.output).toContain('repo/main: Line 4: Unknown tool writeFile')
    await writeFile(file, 'name: main\nsteps: [{tool: readFile, input: {path: input.txt}}]\nreturn: $')
    const direct = await run()
    expect(direct.code, direct.output).toBe(0)
    expect(direct.output).toContain('unique-file-content')
    await writeFile(file, 'name: main\nsteps: [{tool: executeCommand, input: {command: "exit 7"}}, {prompt: Unreachable}]')
    const failure = await run()
    expect(failure.code).not.toBe(0)
    expect(failure.output).toContain('command_exit_code>7')
    expect(requests).toHaveLength(0)
  }))

test('usage limits stop prompts and native workflows even with onError continue', () =>
  withWorkflowCli(async ({ dir, file, run }) => {
    for (const step of ['prompt: Inspect', 'system/plan: {task: Inspect}']) {
      await writeFile(
        file,
        `name: main
steps:
  - prompt: First request
  - ${step}
    onError: continue
  - tool: executeCommand
    input: {command: "touch unexpected"}
`,
      )
      const limited = await run(['--max-messages', '1', 'workflow', '-f', file])
      expect(limited.code, limited.output).not.toBe(0)
      expect(limited.output).toContain('usage limit')
      expect(await Bun.file(join(dir, 'unexpected')).exists()).toBe(false)
    }
  }))

test('a short tier binds child prompts and native workflows, then restores the default', () =>
  withWorkflowCli(
    async ({ dir, file, run, requests }) => {
      await appendFile(
        join(dir, '.polkacodes.yml'),
        'modelTiers:\n  advanced: [{model: reviewer}]\nprices:\n  openai-compatible:\n    reviewer: {inputPrice: 0, outputPrice: 0}\n',
      )
      await writeFile(file, 'name: main\nsteps: [{each: {models: advanced, limit: 3}, do: [repo/inspect]}, {prompt: Summarize}]')
      await writeFile(join(dir, 'inspect.yml'), 'name: inspect\nsteps: [{prompt: Inspect}, {system/plan: {task: Plan}}]')
      const result = await run()
      expect(result.code, result.output).toBe(0)
      expect(requests.map((r) => r.model)).toEqual(['reviewer', 'reviewer', 'test'])
    },
    (_, i) => (i === 1 ? JSON.stringify({ plan: 'Update the tests', files: [] }) : 'Done'),
  ))
