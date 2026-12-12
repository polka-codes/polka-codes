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
} from './errors'
import { McpToolError } from './mcp/errors'
import { runWorkflow, toStructuredWorkflowFailure } from './runWorkflow'
import type { WorkflowProgressEvent } from './workflow-events'
import type { CliToolRegistry } from './workflow-tools'
import { getProjectContext } from './workflows/workflow.utils'

function createTestLogger() {
  return {
    debug: mock(() => {}),
    info: mock(() => {}),
    warn: mock(() => {}),
    error: mock(() => {}),
  }
}

describe('toStructuredWorkflowFailure', () => {
  test('preserves provider error messages', () => {
    const failure = toStructuredWorkflowFailure(new AuthenticationError('openai', 'gpt-test'))

    expect(failure.success).toBe(false)
    expect(failure.errorType).toBe('authentication')
    expect(failure.reason).toContain('openai authentication failed')
  })

  test('classifies quota failures separately', () => {
    const failure = toStructuredWorkflowFailure(new QuotaExceededError('openai', 'gpt-test', 2, 1))

    expect(failure).toMatchObject({
      success: false,
      summaries: [],
      errorType: 'quota',
    })
    expect(failure.reason).toContain('quota exceeded')
  })

  test('classifies message-limit failures separately', () => {
    const failure = toStructuredWorkflowFailure(new MessageLimitExceededError('openai', 'gpt-test', 3, 3))

    expect(failure).toMatchObject({
      success: false,
      summaries: [],
      errorType: 'usage',
    })
    expect(failure.reason).toContain('Message count: 3/3')
  })

  test('classifies configuration failures separately', () => {
    const failure = toStructuredWorkflowFailure(new ConfigurationError('Invalid config'))

    expect(failure).toEqual({
      success: false,
      reason: 'Invalid config',
      summaries: [],
      errorType: 'configuration',
    })
  })

  test('preserves tool failure root causes', () => {
    const failure = toStructuredWorkflowFailure(new ToolExecutionError('getMemoryContext', new Error('memory unavailable')))

    expect(failure).toEqual({
      success: false,
      reason: "Tool 'getMemoryContext' failed: memory unavailable",
      summaries: [],
      errorType: 'tool',
    })
  })

  test('classifies MCP tool failures', () => {
    const failure = toStructuredWorkflowFailure(new McpToolError('rust-tools', 'generateTest', 'provider crashed'))

    expect(failure.errorType).toBe('mcp')
    expect(failure.reason).toContain("Tool 'generateTest' on server 'rust-tools' failed")
  })

  test('falls back to workflow failures for generic errors', () => {
    const failure = toStructuredWorkflowFailure(new Error('unexpected workflow failure'))

    expect(failure).toEqual({
      success: false,
      reason: 'unexpected workflow failure',
      summaries: [],
      errorType: 'workflow',
    })
  })
})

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
          context: {
            apiProvider: 'deepseek',
            model: 'deepseek-chat',
            apiKey: 'test-key',
            config: configPath,
            silent: true,
          },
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
        context: {
          apiProvider: 'deepseek',
          model: 'deepseek-chat',
          apiKey: 'test-key',
          silent: true,
        },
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
        context: {
          apiProvider: 'deepseek',
          model: 'deepseek-chat',
          apiKey: 'test-key',
          silent: true,
        },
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
        context: {
          apiProvider: 'deepseek',
          model: 'deepseek-chat',
          apiKey: 'test-key',
          silent: true,
        },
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
        context: {
          apiProvider: 'deepseek',
          model: 'deepseek-chat',
          apiKey: 'test-key',
          silent: true,
        },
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
        context: {
          apiProvider: 'deepseek',
          model: 'deepseek-chat',
          apiKey: 'test-key',
          silent: true,
        },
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
          context: {
            apiProvider: 'deepseek',
            model: 'deepseek-chat',
            apiKey: 'test-key',
            config: configPath,
            maxMessages: 3,
            silent: true,
          },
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
      context: {
        apiProvider: 'deepseek',
        model: 'deepseek-chat',
        apiKey: 'test-key',
        silent: true,
      },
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

  const errorCases: Array<[string, () => Error]> = [
    ['configuration', () => new ConfigurationError('Invalid config')],
    ['quota', () => new QuotaExceededError('openai', 'gpt-test', 2, 1)],
    ['authentication', () => new AuthenticationError('openai', 'gpt-test')],
    ['model access', () => new ModelAccessError('openai', 'gpt-test', 403)],
    ['provider', () => new ProviderUnavailableError('openai', 'gpt-test', 503)],
    ['MCP', () => new McpToolError('rust-tools', 'generateTest', 'provider crashed')],
    ['tool', () => new ToolExecutionError('getMemoryContext', new Error('memory unavailable'))],
    ['generic workflow', () => new Error('unexpected workflow failure')],
  ]

  for (const [errorType, createError] of errorCases) {
    test(`returns ${errorType} failures as Error exit reasons without an event callback`, async () => {
      const logger = createTestLogger()
      const error = createError()

      const result = await runWorkflow(
        async () => {
          throw error
        },
        {},
        {
          commandName: 'task',
          context: {
            apiProvider: 'deepseek',
            model: 'deepseek-chat',
            apiKey: 'test-key',
            silent: true,
          },
          logger,
          errorResult: 'exitReason',
        },
      )

      expect(result).toEqual({
        type: 'Error',
        error: {
          message: error.message,
          stack: error.stack,
        },
        messages: [],
      })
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
    context: { baseDir, apiProvider: 'deepseek', model: 'deepseek-chat', apiKey: 'fixture', silent: true },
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
