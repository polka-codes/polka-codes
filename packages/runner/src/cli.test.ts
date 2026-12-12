import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { access, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { RUNNER_OUTPUT_MAX_JSON_BYTES } from './output'
import { type WsIncomingMessage, type WsOutgoingMessage, wsOutgoingMessageSchema } from './types'

let runnerCli: string
let buildDirectory: string
const idleConnection = { type: 'connected', commandBatch: { status: 'idle' } } satisfies WsOutgoingMessage

beforeAll(async () => {
  buildDirectory = await mkdtemp(join(tmpdir(), 'runner-cli-build-'))
  // Exercise Node's ws implementation, including HTTP upgrade rejection events.
  const build = await Bun.build({
    entrypoints: [fileURLToPath(new URL('./cli.ts', import.meta.url))],
    target: 'node',
    outdir: buildDirectory,
  })
  expect(build.success).toBe(true)
  runnerCli = join(buildDirectory, 'cli.js')
})

afterAll(async () => {
  await rm(buildDirectory, { recursive: true, force: true })
})

interface RunnerScenario {
  tokenFailure?: 'missing-url' | 'missing-token' | 'http' | 'json' | 'empty'
  tokenFailureAt?: number
  upgradeStatus?: number
  upgradeFailureAt?: number
  policyRejectAt?: number
  disconnectBatch?: 'before-receipt' | 'executing' | 'result' | 'applied-result'
  nextBatch?: Extract<WsIncomingMessage, { type: 'pending_tools' }>
}

async function runRunnerProcess(
  onConnected: WsIncomingMessage | 'reject' | 'reconnect',
  setup?: (directory: string) => Promise<void>,
  githubToken?: string,
  scenario: RunnerScenario = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'runner-lifecycle-'))
  let fixture: Bun.Subprocess<'ignore', 'pipe', 'pipe'> | undefined
  try {
    await setup?.(directory)
    // Run ws under Node, the production runtime; Bun's ws close-handshake cleanup can hang.
    fixture = Bun.spawn(
      [
        'node',
        fileURLToPath(new URL('./test-fixtures/run-runner-session.cjs', import.meta.url)),
        'node',
        runnerCli,
        directory,
        JSON.stringify({ onConnected, githubToken, ...scenario }),
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    )
    const [exitCode, stdout, stderr] = await Promise.all([
      fixture.exited,
      new Response(fixture.stdout).text(),
      new Response(fixture.stderr).text(),
    ])
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' })
    const credentialsSchema = z.object({ sessionToken: z.string(), oidcToken: z.string(), githubToken: z.string().optional() })
    const result = z
      .object({
        exitCode: z.number().int().nullable(),
        api: z.string(),
        tokenRequests: z.array(z.object({ audience: z.string(), authorization: z.string() })),
        upgrades: z.array(credentialsSchema),
        connections: z.array(credentialsSchema),
        messages: z.array(wsOutgoingMessageSchema),
        stdout: z.string(),
        stderr: z.string(),
      })
      .parse(JSON.parse(stdout))
    for (const request of result.tokenRequests) {
      expect(request).toEqual({ audience: `${result.api}/api/ws/runner/lifecycle-test`, authorization: 'Bearer request-secret' })
    }
    for (const [index, upgrade] of result.upgrades.entries()) {
      expect(upgrade).toEqual({ sessionToken: 'test-token', oidcToken: `oidc-token-${index + 1}` })
    }
    for (const secret of ['test-token', 'request-secret', 'url-secret', 'response-secret', 'oidc-token-']) {
      expect(result.stdout + result.stderr).not.toContain(secret)
    }
    return result
  } finally {
    fixture?.kill()
    await rm(directory, { recursive: true, force: true })
  }
}

describe('runner CLI options', () => {
  test('shows the session credential and API options without a GitHub token option', () => {
    const result = Bun.spawnSync(['node', runnerCli, '--help'])
    expect(result.exitCode).toBe(0)
    const help = result.stdout.toString()
    expect(help).toContain('--task-id <id>')
    expect(help).toContain('--session-token <token>')
    expect(help).toContain('--api <url>')
    expect(help).not.toContain('--github-token')
  })

  test.each([
    { args: ['--task-id', 'test'], error: "required option '--session-token <token>' not specified" },
    {
      args: ['--task-id', 'test', '--session-token', 'test-token', '--api', 'http://127.0.0.1:1', '--github-token', 'unused'],
      error: "unknown option '--github-token'",
    },
  ])('rejects $error', ({ args, error }) => {
    const result = Bun.spawnSync(['node', runnerCli, ...args])
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain(error)
    expect(result.stdout.toString()).not.toContain('Attempting to connect')
  })
})

test('cleans up the runner workspace when setup fails', async () => {
  let directory = ''
  try {
    await expect(
      runRunnerProcess({ type: 'done' }, async (path) => {
        directory = path
        throw new Error('Workspace setup failed')
      }),
    ).rejects.toThrow('Workspace setup failed')
    await expect(access(directory)).rejects.toThrow('ENOENT')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

function commands(...commands: string[]): Extract<WsIncomingMessage, { type: 'pending_tools' }> {
  return {
    type: 'pending_tools',
    step: 1,
    requests: commands.map((command, index) => ({ index, tool: 'executeCommand', params: { command } })),
  }
}

describe('runner process completion', () => {
  test.each([0, 7])('bounds noisy command responses while retaining complete console output and exit %i', async (exitCode) => {
    const stdout = `stdout-start\n${'🙂out\n'.repeat(10_000)}stdout-end\n`
    const stderr = `stderr-start\n${'diagnostic\n'.repeat(10_000)}stderr-end\n`
    const result = await runRunnerProcess(commands('node noisy.cjs', 'printf next-command'), async (directory) => {
      await writeFile(
        join(directory, 'noisy.cjs'),
        `process.stdout.write(${JSON.stringify(stdout)}); process.stderr.write(${JSON.stringify(stderr)}); process.exitCode = ${exitCode};`,
      )
    })
    expect(result.stdout).toContain(stdout)
    expect(result.stderr).toContain(stderr)
    expect(result.exitCode).toBe(exitCode === 0 ? 0 : 1)
    const message = result.messages.at(-1)
    expect(message).toMatchObject({
      type: 'pending_tools_response',
      responses: [
        { index: 0, response: { exitCode, outputTruncated: true } },
        { index: 1, response: { exitCode: exitCode === 0 ? 0 : null } },
      ],
    })
    if (message?.type !== 'pending_tools_response') throw new Error('Expected command results before completion')
    const response = message.responses[0].response
    if (typeof response !== 'object' || Array.isArray(response)) throw new Error('Expected structured command output')
    expect(Buffer.byteLength(JSON.stringify(response.stdout))).toBeLessThanOrEqual(RUNNER_OUTPUT_MAX_JSON_BYTES)
    expect(Buffer.byteLength(JSON.stringify(response.stderr))).toBeLessThanOrEqual(RUNNER_OUTPUT_MAX_JSON_BYTES)
    expect(response.stdout).toStartWith('[runner output truncated:')
    expect(response.stdout).toContain('stdout-start\n')
    expect(response.stdout).toEndWith('stdout-end\n')
    expect(response.stderr).toContain('stderr-start\n')
    expect(response.stderr).toEndWith('stderr-end\n')
    expect(result.stdout.includes('$ >>>> $ printf next-command')).toBe(exitCode === 0)
  })

  test('runs without GITHUB_TOKEN and reports successful command results before exiting zero', async () => {
    const result = await runRunnerProcess(commands('test -z "$GITHUB_TOKEN" && printf ok && printf diagnostic >&2'))
    expect(result.messages.at(-1)).toMatchObject({
      type: 'pending_tools_response',
      responses: [{ response: { stdout: 'ok', stderr: 'diagnostic', exitCode: 0 } }],
    })
    expect(result.exitCode).toBe(0)
  })

  test('keeps GITHUB_TOKEN available to commands without forwarding it in the handshake', async () => {
    const result = await runRunnerProcess(commands('printf "%s" "$GITHUB_TOKEN"'), undefined, 'command-github-token')
    expect(result.messages.at(-1)).toMatchObject({
      type: 'pending_tools_response',
      responses: [{ response: { stdout: 'command-github-token', exitCode: 0 } }],
    })
    expect(result.exitCode).toBe(0)
  })

  test('authenticates reconnects with a fresh OIDC token and the session token', async () => {
    const result = await runRunnerProcess('reconnect')
    expect(result.connections).toHaveLength(2)
    expect(result.tokenRequests).toHaveLength(2)
    expect(result.messages).toEqual([idleConnection, idleConnection])
    expect(result.exitCode).toBe(0)
  })

  test('reports failures and skipped commands before exiting nonzero', async () => {
    const result = await runRunnerProcess(commands('exit 7', 'echo must-not-run'))
    expect(result.messages.at(-1)).toMatchObject({
      type: 'pending_tools_response',
      responses: [{ response: { exitCode: 7 } }, { response: { exitCode: null } }],
    })
    expect(result.exitCode).toBe(1)
  })

  test('delivers a processing error and exits without requiring a done response', async () => {
    const result = await runRunnerProcess({
      type: 'pending_tools',
      step: 1,
      requests: [{ index: 0, tool: 'executeCommand', params: { command: 42 } }],
    })
    expect(result.messages.at(-1)).toMatchObject({ type: 'error', message: 'Failed to process message' })
    expect(result.exitCode).toBe(1)
  })

  test('does not reconnect after a protocol rejection', async () => {
    const result = await runRunnerProcess('reject')
    expect(result.messages).toEqual([idleConnection])
    expect(result.exitCode).toBe(1)
    expect(result.stdout).not.toContain('Attempting to reconnect')
  })
})

describe('runner command batch reconnects', () => {
  test('rejects an invalid replay batch index before executing commands', async () => {
    const result = await runRunnerProcess({
      type: 'pending_tools',
      step: 1,
      replayCommandResults: true,
      requests: [{ index: -1, tool: 'executeCommand', params: { command: 'echo command started' } }],
    })
    expect(result.messages.at(-1)).toMatchObject({ type: 'error', message: 'Failed to process message' })
    expect(result.stdout.split('\n').filter((line) => line === 'command started')).toEqual([])
    expect(result.exitCode).toBe(1)
  })

  test('announces idle when a dispatched batch never arrived', async () => {
    const result = await runRunnerProcess({ ...commands('echo command started'), replayCommandResults: true }, undefined, undefined, {
      disconnectBatch: 'before-receipt',
    })
    expect(result.messages).toEqual([idleConnection, idleConnection])
    expect(result.stdout.split('\n').filter((line) => line === 'command started')).toEqual([])
    expect(result.exitCode).toBe(1)
  })

  test('finishes an executing batch once after reconnect and accepts a new batch at the same step', async () => {
    const result = await runRunnerProcess(
      { ...commands('node gated.cjs'), replayCommandResults: true },
      async (directory) => {
        await writeFile(
          join(directory, 'gated.cjs'),
          `const { existsSync } = require('node:fs')
console.log('command started')
const timer = setInterval(() => {
  if (existsSync('release')) {
    clearInterval(timer)
    process.stdout.write('command finished')
  }
}, 10)
`,
        )
      },
      undefined,
      {
        disconnectBatch: 'executing',
        nextBatch: {
          type: 'pending_tools',
          step: 1,
          replayCommandResults: true,
          requests: [{ index: 1, tool: 'executeCommand', params: { command: 'printf next' } }],
        },
      },
    )
    expect(result.messages).toEqual([
      idleConnection,
      { type: 'connected', commandBatch: { status: 'executing', batchIndex: 0 } },
      {
        type: 'pending_tools_response',
        step: 1,
        batchIndex: 0,
        responses: [
          { index: 0, tool: 'executeCommand', response: { stdout: 'command started\ncommand finished', stderr: '', exitCode: 0 } },
        ],
      },
      {
        type: 'pending_tools_response',
        step: 1,
        batchIndex: 1,
        responses: [{ index: 1, tool: 'executeCommand', response: { stdout: 'next', stderr: '', exitCode: 0 } }],
      },
    ])
    expect(result.stdout.split('\n').filter((line) => line === 'command started')).toEqual(['command started'])
    expect(result.exitCode).toBe(0)
  })

  test('replays the exact dropped result, including failed and skipped commands', async () => {
    const result = await runRunnerProcess(
      { ...commands('echo command started; exit 7', 'echo command started'), replayCommandResults: true },
      undefined,
      undefined,
      { disconnectBatch: 'result' },
    )
    const retainedResult = {
      type: 'pending_tools_response',
      step: 1,
      batchIndex: 0,
      responses: [
        { index: 0, tool: 'executeCommand', response: { stdout: 'command started\n', stderr: '', exitCode: 7 } },
        {
          index: 1,
          tool: 'executeCommand',
          response: { stdout: '', stderr: 'Skipped because an earlier command failed.', exitCode: null },
        },
      ],
    } satisfies WsOutgoingMessage
    expect(result.messages).toEqual([
      idleConnection,
      retainedResult,
      { type: 'connected', commandBatch: { status: 'result', batchIndex: 0 } },
      retainedResult,
    ])
    expect(result.stdout.split('\n').filter((line) => line === 'command started')).toEqual(['command started'])
    expect(result.exitCode).toBe(1)
  })

  test('advances on a legacy server without replaying an applied result into the next batch', async () => {
    const result = await runRunnerProcess(commands('printf first'), undefined, undefined, {
      disconnectBatch: 'applied-result',
      nextBatch: { type: 'pending_tools', step: 1, requests: [{ index: 1, tool: 'executeCommand', params: { command: 'printf next' } }] },
    })
    expect(result.messages).toEqual([
      idleConnection,
      {
        type: 'pending_tools_response',
        step: 1,
        responses: [{ index: 0, tool: 'executeCommand', response: { stdout: 'first', stderr: '', exitCode: 0 } }],
      },
      { type: 'connected' },
      {
        type: 'pending_tools_response',
        step: 1,
        responses: [{ index: 1, tool: 'executeCommand', response: { stdout: 'next', stderr: '', exitCode: 0 } }],
      },
    ])
    expect(result.exitCode).toBe(0)
  })
})

describe('runner authentication failures', () => {
  test.each(['missing-url', 'missing-token', 'http', 'json', 'empty'] as const)(
    'fails closed on %s acquisition failure',
    async (tokenFailure) => {
      const result = await runRunnerProcess({ type: 'done' }, undefined, 'independent-github-token', { tokenFailure })
      expect(result.exitCode).toBe(1)
      expect(result.tokenRequests).toHaveLength(tokenFailure.startsWith('missing') ? 0 : 1)
      expect(result.upgrades).toHaveLength(0)
      expect(result.connections).toHaveLength(0)
      expect(result.messages).toEqual([])
      expect(result.stderr).toContain('Runner startup failed:')
      expect(result.stdout).not.toContain('Attempting to reconnect')
      if (tokenFailure.startsWith('missing')) expect(result.stderr).toContain('id-token: write')
    },
  )

  test.each([401, 403])('treats HTTP %i during initial upgrade as terminal', async (upgradeStatus) => {
    const result = await runRunnerProcess({ type: 'done' }, undefined, undefined, { upgradeStatus })
    expect(result.exitCode).toBe(1)
    expect(result.tokenRequests).toHaveLength(1)
    expect(result.upgrades).toHaveLength(1)
    expect(result.connections).toHaveLength(0)
    expect(result.stderr).toContain(`Runner authentication rejected (HTTP ${upgradeStatus})`)
    expect(result.stdout).not.toContain('Attempting to reconnect')
  })

  test.each([401, 403])('does not retry after HTTP %i rejects a reconnect', async (upgradeStatus) => {
    const result = await runRunnerProcess('reconnect', undefined, undefined, { upgradeStatus, upgradeFailureAt: 2 })
    expect(result.exitCode).toBe(1)
    expect(result.tokenRequests).toHaveLength(2)
    expect(result.upgrades).toHaveLength(2)
    expect(result.connections).toHaveLength(1)
    expect(result.stderr).toContain(`Runner authentication rejected (HTTP ${upgradeStatus})`)
  })

  test('does not retry failed token acquisition during reconnect', async () => {
    const result = await runRunnerProcess('reconnect', undefined, undefined, { tokenFailure: 'http', tokenFailureAt: 2 })
    expect(result.exitCode).toBe(1)
    expect(result.tokenRequests).toHaveLength(2)
    expect(result.upgrades).toHaveLength(1)
    expect(result.stderr).toContain('Runner reconnect failed: GitHub OIDC token request failed (HTTP 403).')
  })

  test('does not reconnect after a policy rejection on the second connection', async () => {
    const result = await runRunnerProcess('reconnect', undefined, undefined, { policyRejectAt: 2 })
    expect(result.exitCode).toBe(1)
    expect(result.tokenRequests).toHaveLength(2)
    expect(result.connections).toHaveLength(2)
    expect(result.stderr).toContain('Runner protocol rejected')
  })

  test('cleans up an HTTP 503 upgrade and retains transport retries', async () => {
    const result = await runRunnerProcess('reconnect', undefined, undefined, { upgradeStatus: 503, upgradeFailureAt: 2 })
    expect(result.exitCode).toBe(0)
    expect(result.tokenRequests).toHaveLength(3)
    expect(result.upgrades).toHaveLength(3)
    expect(result.connections).toHaveLength(2)
    expect(result.messages).toEqual([idleConnection, idleConnection])
    expect(result.stderr).toContain('WebSocket upgrade failed (HTTP 503)')
    expect(result.stderr).not.toContain('WebSocket was closed before the connection was established')
  }, 10000)
})

async function git(directory: string, ...args: string[]) {
  const child = Bun.spawn(['git', ...args], { cwd: directory, stdout: 'pipe', stderr: 'pipe' })
  const stderr = await new Response(child.stderr).text()
  expect({ code: await child.exited, stderr }).toEqual({ code: 0, stderr: '' })
  return new Response(child.stdout).text()
}

async function addSubmodule(dir: string) {
  await git(dir, 'init', '-q')
  await git(dir, 'init', '-q', 'module')
  const module = join(dir, 'module')
  await writeFile(join(module, 'file.txt'), 'original')
  await git(module, 'add', '--all')
  await git(module, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'module')
  const head = (await git(module, 'rev-parse', 'HEAD')).trim()
  await git(dir, 'update-index', '--add', '--cacheinfo', `160000,${head},module`)
  await git(dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial')
  return module
}

test('synchronizes exact Git paths, renames, and staged files deleted from the working tree', async () => {
  const names = ['a file.txt', '你好.txt', 'line\nbreak.txt', 'arrow -> file.txt', ' space ', 'nested/file.txt']
  const result = await runRunnerProcess({ type: 'get_files' }, async (dir) => {
    await git(dir, 'init', '-q')
    await writeFile(join(dir, 'old -> name.txt'), 'rename')
    await writeFile(join(dir, 'deleted'), 'deleted')
    await git(dir, 'add', '--all')
    await git(dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial')
    await rename(join(dir, 'old -> name.txt'), join(dir, 'new\n你好.txt'))
    await rm(join(dir, 'deleted'))
    await writeFile(join(dir, 'added-then-deleted'), 'temporary')
    await git(dir, 'add', '--all')
    await rm(join(dir, 'added-then-deleted'))
    await mkdir(join(dir, 'nested'))
    for (const name of names) await writeFile(join(dir, name), name)
  })
  expect(result.exitCode).toBe(0)
  expect(result.messages.at(-1)).toEqual({ type: 'get_files_completed' })
  const files = result.messages.filter((message) => message.type === 'file')
  expect(files.map((message) => message.path).sort()).toEqual([...names, 'new\n你好.txt'].sort())
  expect(files.find((message) => message.path === 'new\n你好.txt')?.content).toBe('rename')
  expect(
    result.messages
      .filter((message) => message.type === 'file_deleted')
      .map((message) => message.path)
      .sort(),
  ).toEqual(['added-then-deleted', 'deleted', 'old -> name.txt'])
})

test('reports an unsupported symbolic link without synchronizing its target as a file', async () => {
  const result = await runRunnerProcess({ type: 'get_files' }, async (dir) => {
    await git(dir, 'init', '-q')
    await writeFile(join(dir, 'target.txt'), 'target content')
    await symlink('target.txt', join(dir, 'link'))
  })
  expect(result.exitCode).toBe(1)
  expect(result.messages.at(-1)).toMatchObject({ type: 'error', message: 'Failed to synchronize changed files' })
  expect(result.messages.some((message) => message.type === 'get_files_completed')).toBe(false)
})

test('synchronizes every submodule file with its exact path', async () => {
  const names = ['file.txt', 'a file.txt', '你好.txt', 'line\nbreak.txt', 'nested/file.txt']
  if (process.platform !== 'win32') names.push('slash\\name.txt')
  const result = await runRunnerProcess({ type: 'get_files' }, async (dir) => {
    const module = await addSubmodule(dir)
    await mkdir(join(module, 'nested'))
    for (const name of names) await writeFile(join(module, name), name)
    for (let i = 0; i < 1001; i++) await writeFile(join(module, `extra-${i}.txt`), 'extra')
  })
  expect(result.exitCode).toBe(0)
  expect(result.messages.at(-1)).toEqual({ type: 'get_files_completed' })
  const files = result.messages.filter((message) => message.type === 'file')
  expect(files).toHaveLength(names.length + 1001)
  for (const name of names) expect(files.find((message) => message.path === `module/${name}`)?.content).toBe(name)
})

test('does not complete synchronization when a submodule file is unreadable', async () => {
  const result = await runRunnerProcess({ type: 'get_files' }, async (dir) => {
    const module = await addSubmodule(dir)
    await symlink('missing-target', join(module, 'broken-link'))
  })
  expect(result.exitCode).toBe(1)
  expect(result.messages.at(-1)).toMatchObject({ type: 'error', message: 'Failed to synchronize changed files' })
  expect(result.messages.some((message) => message.type === 'get_files_completed')).toBe(false)
})

test('synchronizes tracked submodule files even when file-search rules ignore them', async () => {
  const result = await runRunnerProcess({ type: 'get_files' }, async (dir) => {
    const module = await addSubmodule(dir)
    await mkdir(join(module, 'dist'))
    await writeFile(join(module, '.gitignore'), 'ignored.txt\n')
    await writeFile(join(module, 'dist', 'tracked.js'), 'tracked build')
    await writeFile(join(module, 'ignored.txt'), 'tracked despite ignore')
    await git(module, 'add', '-f', 'dist/tracked.js', 'ignored.txt', '.gitignore')
    await writeFile(join(module, 'ignored-untracked.txt'), 'not tracked')
    await writeFile(join(module, '.gitignore'), 'ignored*.txt\n')
  })
  expect(result.exitCode).toBe(0)
  const files = result.messages.filter((message) => message.type === 'file')
  expect(files.find((message) => message.path === 'module/dist/tracked.js')?.content).toBe('tracked build')
  expect(files.find((message) => message.path === 'module/ignored.txt')?.content).toBe('tracked despite ignore')
  expect(files.some((message) => message.path === 'module/ignored-untracked.txt')).toBe(false)
})

test.each(['unstaged', 'staged', 'committed'])('synchronizes %s submodule deletions', async (state) => {
  const result = await runRunnerProcess({ type: 'get_files' }, async (dir) => {
    const module = await addSubmodule(dir)
    await rm(join(module, 'file.txt'))
    if (state !== 'unstaged') await git(module, 'add', '--all')
    if (state === 'committed') await git(module, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'delete')
  })
  expect(result.exitCode).toBe(0)
  expect(result.messages).toContainEqual({ type: 'file_deleted', path: 'module/file.txt' })
  expect(result.messages.at(-1)).toEqual({ type: 'get_files_completed' })
})

test('synchronizes a submodule file recreated after its staged deletion', async () => {
  const result = await runRunnerProcess({ type: 'get_files' }, async (dir) => {
    const module = await addSubmodule(dir)
    await git(module, 'rm', '--cached', '-q', 'file.txt')
    await writeFile(join(module, 'file.txt'), 'recreated')
  })
  expect(result.exitCode).toBe(0)
  expect(result.messages).toContainEqual({ type: 'file', path: 'module/file.txt', content: 'recreated' })
  expect(result.messages).not.toContainEqual({ type: 'file_deleted', path: 'module/file.txt' })
})

test.each(['staged', 'unstaged'])('synchronizes a submodule file replaced with a directory (%s)', async (state) => {
  const result = await runRunnerProcess({ type: 'get_files' }, async (dir) => {
    const module = await addSubmodule(dir)
    if (state === 'staged') await git(module, 'rm', '-q', 'file.txt')
    else await rm(join(module, 'file.txt'))
    await mkdir(join(module, 'file.txt'))
    await writeFile(join(module, 'file.txt', 'child.txt'), 'child')
  })
  expect(result.exitCode).toBe(0)
  expect(result.messages).toContainEqual({ type: 'file_deleted', path: 'module/file.txt' })
  expect(result.messages).toContainEqual({ type: 'file', path: 'module/file.txt/child.txt', content: 'child' })
})

test('synchronizes nested submodules against the original parent commit', async () => {
  const result = await runRunnerProcess({ type: 'get_files' }, async (dir) => {
    const module = await addSubmodule(dir)
    const nested = await addSubmodule(module)
    await git(dir, 'add', 'module')
    await git(dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'record nested module')
    await git(nested, 'mv', 'file.txt', 'new\nname.txt')
    await git(nested, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'rename')
    await git(module, 'add', 'module')
    await git(module, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'update nested module')
  })
  expect(result.exitCode).toBe(0)
  expect(result.messages).toContainEqual({ type: 'file_deleted', path: 'module/module/file.txt' })
  expect(result.messages).toContainEqual({ type: 'file', path: 'module/module/new\nname.txt', content: 'original' })
  expect(result.messages.at(-1)).toEqual({ type: 'get_files_completed' })
})

test('sync preserves the UTF-8 BOM and rejects unrepresentable bytes', async () => {
  const content = '\uFEFF你好'
  const text = await runRunnerProcess({ type: 'get_files' }, async (dir) => {
    await git(dir, 'init', '-q')
    await writeFile(join(dir, 'text.txt'), content)
  })
  expect(text.messages).toContainEqual({ type: 'file', path: 'text.txt', content })
  expect(text.messages.at(-1)).toEqual({ type: 'get_files_completed' })
  const binary = await runRunnerProcess({ type: 'get_files' }, async (dir) => {
    await git(dir, 'init', '-q')
    await writeFile(join(dir, 'image.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  })
  expect(binary.exitCode).toBe(1)
  expect(binary.messages.at(-1)).toMatchObject({ type: 'error', details: expect.stringContaining('image.png') })
  expect(binary.messages.some((message) => message.type === 'file' || message.type === 'get_files_completed')).toBe(false)
})

test('file synchronization rejects Git paths that cannot be represented by the protocol', async () => {
  const result = await runRunnerProcess({ type: 'get_files' }, async (dir) => {
    await git(dir, 'init', '-q')
    await writeFile(join(dir, 'fixture'), 'text')
    const blob = (await git(dir, 'hash-object', '-w', 'fixture')).trim()
    await rm(join(dir, 'fixture'))
    const row = Buffer.concat([Buffer.from(`100644 ${blob}\t`), Buffer.from([0xff, 0])])
    const index = Bun.spawn(['git', 'update-index', '-z', '--index-info'], { cwd: dir, stdin: row })
    expect(await index.exited).toBe(0)
  })
  expect(result.exitCode).toBe(1)
  expect(result.messages.at(-1)).toMatchObject({ type: 'error', details: expect.stringContaining('Git path') })
  expect(result.messages.some((message) => message.type === 'file_deleted' || message.type === 'get_files_completed')).toBe(false)
})
