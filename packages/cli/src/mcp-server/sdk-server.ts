import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { Logger } from '@polka-codes/core'
import type { ZodType } from 'zod'
import type { ModelOverride } from '../ApiProviderConfig'

export type McpServerToolContext = {
  logger: Logger
  defaultProvider?: ModelOverride & { apiKey?: string }
  configPaths?: string[]
}

export interface McpServerTool<Input extends Record<string, unknown> = Record<string, unknown>> {
  name: string
  description: string
  inputSchema: ZodType<Input>
  handler(args: Input, context: McpServerToolContext): Promise<unknown>
}

// Infer handler arguments from each schema before collecting the tools into one list.
export function defineTool<Input extends Record<string, unknown>>(tool: McpServerTool<Input>): McpServerTool {
  return tool
}

export function createPolkaCodesMcpServer(tools: readonly McpServerTool[], context: McpServerToolContext): McpServer {
  const server = new McpServer({ name: 'polka-codes', version: '1.0.0' }, { capabilities: { tools: {}, resources: {}, prompts: {} } })

  for (const { name, description, inputSchema, handler } of tools) {
    server.registerTool(name, { description, inputSchema }, async (args) => {
      try {
        const result = await handler(args, context)
        const text = typeof result === 'string' ? result : (JSON.stringify(result, null, 2) ?? '')
        return { content: [{ type: 'text' as const, text }] }
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error)
        context.logger.debug(`Tool '${name}' failed:`, error)
        return { content: [{ type: 'text' as const, text }], isError: true }
      }
    })
    context.logger.debug(`Registered MCP tool: ${name}`)
  }

  return server
}
