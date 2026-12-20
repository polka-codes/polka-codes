import { describe, expect, mock, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolResponse, ToolSignature, UsageMeter } from '@polka-codes/core'
import {
  AuthenticationError,
  ConfigurationError,
  MessageLimitExceededError,
  ModelAccessError,
  ProviderUnavailableError,
  QuotaExceededError,
  ToolExecutionError,
  UserCancelledError,
} from './errors'
import { createLogger } from './logger'
import { McpToolError } from './mcp/errors'
import { runWorkflow, type WorkflowFailureType } from './runWorkflow'
import type { WorkflowProgressEvent } from './workflow-events'
import type { CliToolRegistry } from './workflow-tools'
import { getProjectContext } from './workflows/workflow.utils'

const testContext = { apiProvider: 'deepseek', model: 'deepseek-chat', apiKey: 'test-key', silent: true } as const

function createTestLogger() {
  return {
    debug: mock(() => {}),
    info: mock(() => {}),
    warn: mock(() => {}),
    error: mock(() => {}),
  }
}

describe('runWorkflow progress events', () => {
  test('exposes connected MCP tools through the workflow context', async () => {
    const logger = createTestLogger()
    const testDir = await mkdtemp(join(tmpdir(), 'polka-run-workflow-mcp-'))
    const configPath = join(testDir, '.polkacodes.yml')
    const serverScript = `
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

const server = new McpServer({ name: 'workflow-test', version: '1.0.0' })
server.registerTool(
  'echo',
  { description: 'Echo text', inputSchema: { text: z.string() } },
  async ({ text }) => ({ content: [{ type: 'text', text }] }),
)
await server.connect(new StdioServerTransport())
`

    await writeFile(
      configPath,
      `mcpServers:
  fixture:
    command: ${JSON.stringify(process.execPath)}
    args:
      - --cwd
      - ${JSON.stringify(join(process.cwd(), 'packages/cli'))}
      - -e
      - ${JSON.stringify(serverScript)}
`,
    )

    type FixtureTools = {
      'fixture/echo': ToolSignature<{ text: string }, ToolResponse>
    }

    try {
      const result = await runWorkflow<Record<never, never>, ToolResponse, FixtureTools>(
        async (_input, { tools }) => tools['fixture/echo']({ text: 'hello from MCP' }),
        {},
        {
          commandName: 'code',
          context: { ...testContext, config: configPath },
          logger,
        },
      )

      expect(result).toEqual({ success: true, message: { type: 'text', value: 'hello from MCP' } })
    } finally {
      await rm(testDir, { recursive: true, force: true })
    }
  })

  test('emits workflow lifecycle events for successful object results', async () => {
    const events: WorkflowProgressEvent[] = []
    const logger = createTestLogger()

    const result = await runWorkflow(
      async () => {
        return { success: true, summaries: [] }
      },
      {},
      {
        commandName: 'code',
        context: testContext,
        logger,
        onEvent: (event) => {
          events.push(event)
        },
      },
    )

    expect(result).toEqual({ success: true, summaries: [] })
    expect(events).toContainEqual({ kind: 'workflow-started' })
    expect(events).toContainEqual({ kind: 'workflow-finished', success: true })
  })

  test('marks workflow lifecycle as failed for unsuccessful object results', async () => {
    const events: WorkflowProgressEvent[] = []
    const logger = createTestLogger()

    const result = await runWorkflow(
      async () => {
        return { success: false, reason: 'no changes', summaries: [] }
      },
      {},
      {
        commandName: 'code',
        context: testContext,
        logger,
        onEvent: (event) => {
          events.push(event)
        },
      },
    )

    expect(result).toEqual({ success: false, reason: 'no changes', summaries: [] })
    expect(events).toContainEqual({ kind: 'workflow-finished', success: false })
  })

  test('marks workflow lifecycle as failed for failed ExitReason results', async () => {
    const events: WorkflowProgressEvent[] = []
    const logger = createTestLogger()

    const result = await runWorkflow(
      async () => {
        return { type: 'Error' as const, error: { message: 'provider failed' }, messages: [] }
      },
      {},
      {
        commandName: 'task',
        context: testContext,
        logger,
        onEvent: (event) => {
          events.push(event)
        },
      },
    )

    expect(result).toEqual({ type: 'Error', error: { message: 'provider failed' }, messages: [] })
    expect(events).toContainEqual({ kind: 'workflow-finished', success: false })
    expect(logger.info).toHaveBeenCalledWith('\n\nWorkflow failed.')
    expect(logger.info).not.toHaveBeenCalledWith('\n\nWorkflow completed successfully.')
  })

  test('does not classify unrelated type fields as failed ExitReason results', async () => {
    const events: WorkflowProgressEvent[] = []
    const logger = createTestLogger()

    const result = await runWorkflow(
      async () => {
        return { type: 'summary', value: 'ok' }
      },
      {},
      {
        commandName: 'task',
        context: testContext,
        logger,
        onEvent: (event) => {
          events.push(event)
        },
      },
    )

    expect(result).toEqual({ type: 'summary', value: 'ok' })
    expect(events).toContainEqual({ kind: 'workflow-finished', success: true })
  })

  test('does not let usage meter observer failures alter workflow results', async () => {
    const logger = createTestLogger()

    const result = await runWorkflow(
      async () => {
        return { success: true, summaries: [] }
      },
      {},
      {
        commandName: 'code',
        context: testContext,
        logger,
        onUsageMeterCreated: () => {
          throw new Error('observer failed')
        },
      },
    )

    expect(result).toEqual({ success: true, summaries: [] })
    expect(logger.warn).toHaveBeenCalledWith('Usage meter callback failed: observer failed')
  })

  test('configures usage limits from resolved CLI and command options', async () => {
    const logger = createTestLogger()
    const testDir = await mkdtemp(join(tmpdir(), 'polka-run-workflow-'))
    const configPath = join(testDir, '.polkacodes.yml')
    await writeFile(
      configPath,
      `budget: 10
commands:
  code:
    budget: 4
`,
    )

    try {
      let limits: ReturnType<UsageMeter['isLimitExceeded']> | undefined
      const result = await runWorkflow(
        async () => ({ success: true, summaries: [] }),
        {},
        {
          commandName: 'code',
          context: { ...testContext, config: configPath, maxMessages: 3 },
          logger,
          onUsageMeterCreated: (meter) => {
            limits = meter.isLimitExceeded()
          },
        },
      )

      expect(result).toEqual({ success: true, summaries: [] })
      expect(limits).toMatchObject({ maxMessages: 3, maxCost: 4 })
    } finally {
      await rm(testDir, { recursive: true, force: true })
    }
  })

  test('preserves custom provider setup and reports setup failures', async () => {
    const events: WorkflowProgressEvent[] = []
    const logger = createTestLogger()
    const setupError = new Error('custom provider setup failed')
    const getProvider = mock(() => {
      throw setupError
    })
    const options = {
      commandName: 'code',
      context: testContext,
      logger,
      getProvider,
      onEvent: (event: WorkflowProgressEvent) => {
        events.push(event)
      },
      errorResult: 'exitReason' as const,
    }

    const result = await runWorkflow(
      async () => {
        throw new Error('workflow should not run')
      },
      {},
      options,
    )

    expect(getProvider).toHaveBeenCalledTimes(1)
    expect(options.getProvider).toBe(getProvider)
    expect(result).toEqual({
      type: 'Error',
      error: { message: setupError.message, stack: setupError.stack },
      messages: [],
    })
    expect(events).toContainEqual({ kind: 'workflow-finished', success: false })
  })
})

describe('runWorkflow terminal error results', () => {
  test('returns configuration failures raised before workflow execution', async () => {
    const logger = createTestLogger()
    let workflowExecuted = false
    const testDir = await mkdtemp(join(tmpdir(), 'polka-run-workflow-'))
    const configPath = join(testDir, '.polkacodes.yml')
    await writeFile(
      configPath,
      `commands:
  task-contract-test:
    provider: unsupported
    model: test-model
`,
    )

    try {
      const result = await runWorkflow(
        async () => {
          workflowExecuted = true
          return { type: 'Exit' as const, message: 'done', messages: [] }
        },
        {},
        {
          commandName: 'task-contract-test',
          context: { config: configPath, silent: true },
          logger,
          errorResult: 'exitReason',
        },
      )

      expect(workflowExecuted).toBe(false)
      expect(result).toMatchObject({
        type: 'Error',
        error: { message: 'Unsupported AI provider: unsupported' },
        messages: [],
      })
    } finally {
      await rm(testDir, { recursive: true, force: true })
    }
  })

  const options = {
    commandName: 'task',
    context: testContext,
    logger: createLogger({ verbose: -1 }),
  }

  test('reports option errors before running the workflow and rethrows by default', async () => {
    const workflow = mock(async () => 'done')
    const events: WorkflowProgressEvent[] = []
    const invalid = { ...options, context: { ...options.context, budget: -1 } }
    const reason = 'Budget must be a non-negative number'
    const result = await runWorkflow(
      workflow,
      {},
      {
        ...invalid,
        errorResult: 'structured',
        onEvent: (event) => {
          events.push(event)
        },
      },
    )
    expect(result).toEqual({ success: false, errorType: 'configuration', reason, summaries: [] })
    expect(events).toEqual([{ kind: 'workflow-started' }, { kind: 'workflow-finished', success: false }])
    await expect(runWorkflow(workflow, {}, invalid)).rejects.toThrow(reason)
    expect(workflow).not.toHaveBeenCalled()
  })

  const errorCases: Array<[WorkflowFailureType, Error, string]> = [
    ['configuration', new ConfigurationError('Invalid config'), 'Invalid config'],
    ['quota', new QuotaExceededError('openai', 'gpt-test', 2, 1), 'quota exceeded'],
    ['usage', new MessageLimitExceededError('openai', 'gpt-test', 3, 3), 'Message count: 3/3'],
    ['authentication', new AuthenticationError('openai', 'gpt-test'), 'openai authentication failed'],
    ['model_access', new ModelAccessError('openai', 'gpt-test', 403), 'HTTP 403'],
    ['provider', new ProviderUnavailableError('openai', 'gpt-test', 503), 'HTTP 503'],
    ['mcp', new McpToolError('rust-tools', 'generateTest', 'provider crashed'), "Tool 'generateTest' on server 'rust-tools' failed"],
    [
      'tool',
      new ToolExecutionError('getMemoryContext', new Error('memory unavailable')),
      "Tool 'getMemoryContext' failed: memory unavailable",
    ],
    ['workflow', new Error('unexpected workflow failure'), 'unexpected workflow failure'],
    ['user_cancelled', new UserCancelledError('Skip this step'), 'Skip this step'],
  ]

  for (const [errorType, error, message] of errorCases) {
    test(`preserves ${errorType} failures in structured and terminal results`, async () => {
      const workflow = async () => {
        throw error
      }
      const structured = await runWorkflow(workflow, {}, { ...options, errorResult: 'structured' })
      expect(structured).toEqual({ success: false, reason: error.message, summaries: [], errorType })
      expect(structured.reason).toContain(message)

      const terminal = await runWorkflow(workflow, {}, { ...options, errorResult: 'exitReason' })
      if (errorType === 'user_cancelled') {
        expect(terminal).toEqual({ type: 'Exit', message: error.message, messages: [] })
      } else {
        expect(terminal).toEqual({ type: 'Error', error: { message: error.message, stack: error.stack }, messages: [] })
      }
    })
  }
})

test('overlapping workflow invocations keep their files, subprocesses and rules in their own project', async () => {
  const host = process.cwd()
  const root = await realpath(await mkdtemp(join(tmpdir(), 'polka-workflow-roots-')))
  const a = join(root, 'a')
  const b = join(root, 'b')
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const options = (baseDir: string) => ({
    commandName: 'code',
    context: { ...testContext, baseDir },
    logger: createTestLogger(),
  })
  try {
    for (const directory of [a, b]) {
      await mkdir(directory)
      await writeFile(join(directory, 'marker'), directory)
      await writeFile(join(directory, 'AGENTS.md'), directory)
    }
    const run = (dir: string) =>
      runWorkflow<{ stateless: boolean }, string | null, CliToolRegistry>(
        async (input, ctx) => {
          if (dir === a) {
            started.resolve()
            await release.promise
          }
          expect(process.cwd()).toBe(host)
          expect(ctx.cwd).toBe(dir)
          expect(await getProjectContext(input.config, 'code', ctx.cwd)).toContain(dir)
          const marker = await ctx.tools.readFile({ path: 'marker' })
          const command = await ctx.tools.executeCommand({ command: 'cat', args: ['marker'] })
          expect(command).toMatchObject({ exitCode: 0, stdout: dir })
          await ctx.tools.writeToFile({ path: 'output', content: command.stdout })
          return marker
        },
        { stateless: true },
        options(dir),
      )
    const first = run(a)
    try {
      await Promise.race([started.promise, first])
      expect(await run(b)).toBe(b)
    } finally {
      release.resolve()
    }
    expect(await first).toBe(a)
    for (const dir of [a, b]) expect(await readFile(join(dir, 'output'), 'utf8')).toBe(dir)
    const failure = await runWorkflow(
      async () => {
        throw new Error('fixture failure')
      },
      { stateless: true },
      { ...options(a), errorResult: 'structured' },
    )
    expect(failure).toMatchObject({ success: false, reason: 'fixture failure' })
    expect(process.cwd()).toBe(host)
  } finally {
    release.resolve()
    await rm(root, { recursive: true, force: true })
  }
})
