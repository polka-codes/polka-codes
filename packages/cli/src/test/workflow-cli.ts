import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'

const cli = fileURLToPath(new URL('../bin.ts', import.meta.url))
const requestSchema = z.object({
  model: z.string(),
  messages: z.array(z.object({ role: z.string(), content: z.unknown() })),
  tools: z.array(z.object({ function: z.object({ name: z.string() }) })).default([]),
})
type ModelRequest = z.infer<typeof requestSchema>
type Reply = Response | string | { name: string; arguments: string }[]

export async function runCli(dir: string, args: string[]) {
  const child = Bun.spawn([process.execPath, cli, ...args], {
    cwd: dir,
    env: { ...process.env, HOME: dir },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  return { code, output: stdout + stderr }
}

export async function withWorkflowCli(
  test: (fixture: {
    dir: string
    file: string
    run: (args?: string[]) => ReturnType<typeof runCli>
    requests: ModelRequest[]
  }) => Promise<void>,
  reply: (request: ModelRequest, index: number) => Reply = () => 'Finished',
) {
  const requests: ModelRequest[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const body = requestSchema.parse(await request.json())
      requests.push(body)
      const result = reply(body, requests.length - 1)
      if (result instanceof Response) return result
      const delta =
        typeof result === 'string'
          ? { role: 'assistant', content: result }
          : { role: 'assistant', tool_calls: result.map((fn, index) => ({ index, id: `call-${index}`, type: 'function', function: fn })) }
      const base = { id: 'test', object: 'chat.completion.chunk', created: 1, model: body.model }
      const chunks = [
        { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
        { ...base, choices: [{ index: 0, delta: {}, finish_reason: typeof result === 'string' ? 'stop' : 'tool_calls' }] },
      ]
      return new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  })
  const dir = await mkdtemp(join(tmpdir(), 'workflow-cli-'))
  try {
    await mkdir(join(dir, '.config/polkacodes'), { recursive: true })
    await writeFile(
      join(dir, '.config/polkacodes/config.yml'),
      'prices:\n  OpenAI Compatible:\n    test: { inputPrice: 0, outputPrice: 0 }\nmemory:\n  enabled: false\n',
    )
    await writeFile(
      join(dir, '.polkacodes.yml'),
      `defaultProvider: openai-compatible\ndefaultModel: test\nretryCount: 0\nproviders:\n  openai-compatible:\n    apiKey: fixture-provider-key\n    baseUrl: http://127.0.0.1:${server.port}/v1\n`,
    )
    const file = join(dir, 'workflow.yml')
    const run = (args = ['workflow', '-f', file]) => runCli(dir, ['--yes', ...args])
    await test({ dir, file, run, requests })
  } finally {
    server.stop(true)
    await rm(dir, { recursive: true, force: true })
  }
}
