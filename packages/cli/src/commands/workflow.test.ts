import { expect, test } from 'bun:test'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'

const cli = fileURLToPath(new URL('../bin.ts', import.meta.url))
const requestSchema = z.object({
  messages: z.array(z.unknown()),
  tools: z.array(z.object({ function: z.object({ name: z.string() }) })).default([]),
})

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
      const child = Bun.spawn([process.execPath, cli, 'workflow', ...scenario.args], {
        cwd: dir,
        env: { ...process.env, HOME: dir },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      expect(stdout + stderr).toContain(scenario.error)
      expect(code).not.toBe(0)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
}

test('workflow CLI uses supported handlers, enforces step allow-lists, and rejects unknown tools before execution', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-tools-'))
  const requests: z.infer<typeof requestSchema>[] = []
  const calls = [
    { name: 'readFile', arguments: JSON.stringify({ path: 'input.txt' }) },
    { name: 'executeCommand', arguments: JSON.stringify({ command: 'printf command-output > executed.txt' }) },
    { name: 'writeToFile', arguments: JSON.stringify({ path: 'forbidden.txt', content: 'forbidden' }) },
  ]
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      requests.push(requestSchema.parse(await request.json()))
      const delta =
        requests.length === 1
          ? { role: 'assistant', tool_calls: calls.map((fn, index) => ({ index, id: `call-${index}`, type: 'function', function: fn })) }
          : { role: 'assistant', content: 'Finished' }
      const base = { id: 'test', object: 'chat.completion.chunk', created: 1, model: 'test' }
      const chunks = [
        { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
        { ...base, choices: [{ index: 0, delta: {}, finish_reason: requests.length === 1 ? 'tool_calls' : 'stop' }] },
      ]
      return new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  })
  try {
    await mkdir(join(dir, '.config/polkacodes'), { recursive: true })
    await writeFile(
      join(dir, '.config/polkacodes/config.yml'),
      'prices:\n  OpenAI Compatible:\n    test: { inputPrice: 0, outputPrice: 0 }\nmemory:\n  enabled: false\n',
    )
    await writeFile(join(dir, 'input.txt'), 'unique-file-content')
    await writeFile(
      join(dir, '.polkacodes.yml'),
      `defaultProvider: openai-compatible\ndefaultModel: test\nretryCount: 0\nproviders:\n  openai-compatible:\n    apiKey: fixture-provider-key\n    baseUrl: http://127.0.0.1:${server.port}/v1\n`,
    )
    const file = join(dir, 'workflow.yml')
    await writeFile(
      file,
      'name: main\ntools: [readFile, executeCommand, writeToFile]\nsteps: [{prompt: Inspect, tools: [readFile, executeCommand]}]',
    )
    const run = async (args = ['workflow', '-f', file]) => {
      const child = Bun.spawn([process.execPath, cli, '--yes', ...args], {
        cwd: dir,
        env: { ...process.env, HOME: dir },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      return { code, output: stdout + stderr }
    }
    const result = await run()
    expect(result.code, result.output).toBe(0)
    expect(requests[0].tools.map((tool) => tool.function.name).sort()).toEqual(['executeCommand', 'readFile'])
    expect(await readFile(join(dir, 'executed.txt'), 'utf8')).toBe('command-output')
    expect(JSON.stringify(requests.at(-1)?.messages)).toContain('unique-file-content')
    expect(await Bun.file(join(dir, 'forbidden.txt')).exists()).toBe(false)
    expect(JSON.stringify(requests.at(-1)?.messages)).toContain('writeToFile')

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

    const count = requests.length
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
    expect(requests).toHaveLength(count)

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
  } finally {
    server.stop(true)
    await rm(dir, { recursive: true, force: true })
  }
})
