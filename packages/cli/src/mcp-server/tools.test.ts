import { describe, expect, mock, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { z } from 'zod'
import { createPolkaCodesMcpServer } from './sdk-server'
import { polkaCodesTools as tools } from './tools'

const logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

function getTool(name: string) {
  const tool = tools.find((candidate) => candidate.name === name)
  if (!tool) {
    throw new Error(`Missing MCP tool: ${name}`)
  }
  return tool
}

async function withClient(server: ReturnType<typeof createPolkaCodesMcpServer>, run: (client: Client) => Promise<void>) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test-client', version: '1' })
  try {
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    await run(client)
  } finally {
    await Promise.all([client.close(), server.close()])
  }
}

describe('MCP server', () => {
  test('passes validated inputs and server defaults to the handler and serializes objects', async () => {
    const server = createPolkaCodesMcpServer(
      [
        {
          name: 'inspect',
          description: 'Report the resolved request.',
          inputSchema: z.object({ items: z.array(z.object({ name: z.string().trim() })), limit: z.number().default(3) }),
          handler: async (args, context) => ({ ...args, model: context.defaultProvider?.model }),
        },
      ],
      { logger, defaultProvider: { provider: 'fixture', model: 'test-model' } },
    )

    await withClient(server, async (client) => {
      const args = { items: [{ name: ' first ' }] }
      const result = await client.callTool({ name: 'inspect', arguments: args })
      expect(result.isError).not.toBe(true)
      expect(result.content).toEqual([
        { type: 'text', text: JSON.stringify({ items: [{ name: 'first' }], limit: 3, model: 'test-model' }, null, 2) },
      ])
      const invalid = await client.callTool({ name: 'inspect', arguments: { items: [false] } })
      expect(invalid.isError).toBe(true)
    })
  })

  test('reports handler errors, logs the cause and continues serving text responses', async () => {
    const error = new Error('Fixture failed')
    const debug = mock(() => {})
    const server = createPolkaCodesMcpServer(
      [
        {
          name: 'fail',
          description: 'Fail.',
          inputSchema: z.object({}),
          handler: async () => {
            throw error
          },
        },
        { name: 'ping', description: 'Check the server.', inputSchema: z.object({}), handler: async () => 'ready' },
      ],
      { logger: { ...logger, debug } },
    )

    await withClient(server, async (client) => {
      expect(debug).toHaveBeenCalledWith('Registered MCP tool: ping')
      const failure = await client.callTool({ name: 'fail', arguments: {} })
      expect(failure).toMatchObject({ isError: true, content: [{ type: 'text', text: error.message }] })
      expect(debug).toHaveBeenCalledWith("Tool 'fail' failed:", error)
      const success = await client.callTool({ name: 'ping', arguments: {} })
      expect(success.isError).not.toBe(true)
      expect(success.content).toEqual([{ type: 'text', text: 'ready' }])
    })
  })
})

describe('MCP tool contracts', () => {
  test('uses server config paths and reports an explicit config error over MCP', async () => {
    const missing = join(tmpdir(), randomUUID(), 'required.yml')
    const server = createPolkaCodesMcpServer(tools, { logger, configPaths: [missing] })
    await withClient(server, async (client) => {
      const result = await client.callTool({ name: 'plan', arguments: { task: 'Plan a small documentation fix' } })
      expect(result.isError).toBe(true)
      expect(result.content).toEqual([{ type: 'text', text: expect.stringContaining(missing) }])
    })
  })

  test('exposes tool descriptions and input schemas over MCP', async () => {
    await withClient(createPolkaCodesMcpServer(tools, { logger }), async (client) => {
      const result = await client.listTools()
      expect(result.tools).toHaveLength(tools.length)
      expect(JSON.stringify(result.tools, null, 2)).toMatchSnapshot()
    })
  })

  test('keeps argument documentation out of tool descriptions', () => {
    for (const tool of tools) {
      expect(tool.description.length).toBeGreaterThan(0)
      expect(tool.description).not.toContain('Parameters:')
    }
  })

  test('validates commit staging inputs', () => {
    const commit = getTool('commit')

    expect(commit.inputSchema.safeParse({ message: ' ', stageFiles: 'all' }).success).toBe(false)
    expect(commit.inputSchema.safeParse({ stageFiles: [] }).success).toBe(false)
    expect(commit.inputSchema.safeParse({ message: 'Explain why', stageFiles: ['src/file.ts'] }).success).toBe(true)
  })

  test('rejects conflicting review targets', () => {
    const review = getTool('review')

    expect(review.inputSchema.safeParse({ pr: 12, range: 'main...HEAD' }).success).toBe(false)
    expect(review.inputSchema.safeParse({ pr: 0 }).success).toBe(false)
    expect(review.inputSchema.safeParse({ files: [] }).success).toBe(false)
    expect(review.inputSchema.safeParse({ range: 'main...HEAD', files: ['src/file.ts'] }).success).toBe(true)
  })

  test('lists and removes wildcard topics only in the requested project, with literal batch names', async () => {
    const home = await mkdtemp(join(tmpdir(), 'polka-mcp-'))
    const client = new Client({ name: 'test-client', version: '1' })
    const project = join(home, 'first')
    const other = join(home, 'second')
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: { project, ...args } })
      expect(result.isError).not.toBe(true)
      return result.content
    }

    try {
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [join(import.meta.dirname, '../index.ts'), '--silent', 'mcp-server'],
          cwd: home,
          env: { HOME: home },
        }),
      )
      const topic = 'plan.[v1]:ab'
      const pattern = 'plan.[v1]:?*'
      await call('memory_update', { operation: 'replace', topics: [topic, 'planXv:ab', 'plan*'], content: ['first', 'keep', 'literal'] })
      await call('memory_update', { project: other, operation: 'replace', topic, content: 'second' })
      expect(await call('memory_list', { pattern })).toEqual([{ type: 'text', text: `Memory topics (1):\n${topic}` }])
      expect(await call('memory_update', { operation: 'remove', topic: pattern })).toEqual([
        { type: 'text', text: `Removed 1 topic(s) matching pattern "${pattern}":\n${topic}` },
      ])
      await call('memory_update', { operation: 'remove', topics: ['plan*'] })
      expect(await call('memory_list', {})).toEqual([{ type: 'text', text: 'Memory topics (1):\nplanXv:ab' }])
      expect(await call('memory_read', { project: other, topic })).toEqual([{ type: 'text', text: 'second' }])
    } finally {
      await client.close()
      await rm(home, { recursive: true, force: true })
    }
  })

  test('applies memory defaults and validates update modes', () => {
    expect(getTool('memory_read').inputSchema.parse({ project: '/project' })).toEqual({
      project: '/project',
      topic: ':default:',
    })
    expect(getTool('memory_query').inputSchema.parse({ project: '/project' })).toEqual({
      project: '/project',
      operation: 'select',
    })

    const update = getTool('memory_update').inputSchema
    expect(update.safeParse({ project: '/project', operation: 'append' }).success).toBe(false)
    expect(update.safeParse({ project: '/project', operation: 'remove', content: 'unexpected' }).success).toBe(false)
    expect(
      update.safeParse({ project: '/project', operation: 'append', topic: ':one:', topics: [':two:'], content: 'value' }).success,
    ).toBe(false)
    expect(update.safeParse({ project: '/project', operation: 'append', topic: ':one:', content: ['value'] }).success).toBe(false)
    expect(update.safeParse({ project: '/project', operation: 'replace', topics: [':one:', ':two:'], content: ['one'] }).success).toBe(
      false,
    )
    expect(update.safeParse({ project: '/project', operation: 'replace', topics: [':one:', ':two:'], content: 'shared' }).success).toBe(
      true,
    )
  })
})
