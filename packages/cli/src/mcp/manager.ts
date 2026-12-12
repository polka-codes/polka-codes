import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import {
  convertJsonSchemaToZod,
  type FullToolInfo,
  type JsonSchema,
  type Logger,
  type McpServerConfig,
  type ToolResponse,
} from '@polka-codes/core'
import { z } from 'zod'
import { McpConnectionError, McpToolError } from './errors'

const toolArguments = z.record(z.string(), z.unknown())

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class McpManager {
  readonly #connections = new Map<string, Client>()
  readonly #tools = new Map<string, { serverName: string; client: Client; name: string; info: FullToolInfo }>()
  readonly #logger: Logger

  readonly #cwd: string

  constructor(logger: Logger = console, cwd = process.cwd()) {
    this.#cwd = cwd
    this.#logger = logger
  }

  async connectToServers(servers: Record<string, McpServerConfig>): Promise<void> {
    for (const [name, config] of Object.entries(servers)) {
      try {
        await this.connectToServer(name, config)
      } catch (error) {
        const cause = error instanceof McpConnectionError && error.cause ? error.cause : error
        this.#logger.warn(`Could not connect to MCP server '${name}': ${errorMessage(cause)}`)
      }
    }
  }

  async connectToServer(serverName: string, config: McpServerConfig): Promise<void> {
    if (this.#connections.has(serverName)) return

    const [{ Client }, { StdioClientTransport }] = await Promise.all([
      import('@modelcontextprotocol/sdk/client/index.js'),
      import('@modelcontextprotocol/sdk/client/stdio.js'),
    ])
    const client = new Client({ name: `polka-codes-${serverName}`, version: '1.0.0' })
    try {
      await client.connect(new StdioClientTransport({ command: config.command, args: config.args, env: config.env, cwd: this.#cwd }))
      const { tools } = await client.listTools()
      this.#connections.set(serverName, client)
      for (const tool of tools) {
        if (config.tools?.[tool.name] === false) continue
        const name = `${serverName}/${tool.name}`
        try {
          const parameters = convertJsonSchemaToZod(tool.inputSchema as JsonSchema)
          if (!(parameters instanceof z.ZodObject)) throw new Error('Input schema must describe an object')
          this.#tools.set(name, {
            serverName,
            client,
            name: tool.name,
            info: {
              name,
              description: tool.description || `MCP tool: ${name}`,
              parameters,
              handler: (_provider, args, signal) => this.invokeTool(name, args, signal),
            },
          })
        } catch (error) {
          this.#logger.warn(`Skipping MCP tool '${name}': ${errorMessage(error)}`)
        }
      }
      this.#logger.info(`Connected to MCP server '${serverName}'`)
    } catch (error) {
      await this.#close(serverName, client)
      throw new McpConnectionError(serverName, error instanceof Error ? error : new Error(String(error)))
    }
  }

  async #close(name: string, client: Client): Promise<void> {
    try {
      await client.close()
    } catch (error) {
      this.#logger.warn(`Could not disconnect from MCP server '${name}': ${errorMessage(error)}`)
    }
  }

  async disconnectAll(): Promise<void> {
    await Promise.all([...this.#connections].map(([name, client]) => this.#close(name, client)))
    this.#connections.clear()
    this.#tools.clear()
  }

  hasTool(name: string): boolean {
    return this.#tools.has(name)
  }

  getFullToolInfos(): FullToolInfo[] {
    return [...this.#tools.values()].map(({ info }) => info)
  }

  async invokeTool(name: string, input: unknown, signal?: AbortSignal): Promise<ToolResponse> {
    const tool = this.#tools.get(name)
    if (!tool) return { success: false, message: { type: 'error-text', value: `Tool not found: ${name}` } }

    const args = toolArguments.safeParse(input)
    if (!args.success) return { success: false, message: { type: 'error-text', value: args.error.message } }

    const result = await tool.client.callTool({ name: tool.name, arguments: args.data }, undefined, { signal }).catch((error: unknown) => {
      signal?.throwIfAborted()
      throw new McpToolError(tool.serverName, tool.name, errorMessage(error), error instanceof Error ? error : undefined)
    })
    const text = Array.isArray(result.content) ? result.content.filter((part) => part.type === 'text').map((part) => part.text) : []
    const value = text.length ? text.join('\n') : JSON.stringify(result, null, 2)
    return result.isError === true
      ? { success: false, message: { type: 'error-text', value } }
      : { success: true, message: { type: 'text', value } }
  }
}
