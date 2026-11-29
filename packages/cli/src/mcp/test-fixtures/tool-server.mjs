import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

const server = new McpServer({ name: 'tool-policy-fixture', version: '1.0.0' })
for (const name of ['disabled', 'enabled', 'configured', 'unspecified']) {
  server.registerTool(name, { inputSchema: { fail: z.boolean().optional() } }, async ({ fail }) =>
    fail ? { isError: true, content: [{ type: 'text', text: 'Fixture tool failed' }] } : { content: [{ type: 'text', text: name }] },
  )
}
await server.connect(new StdioServerTransport())
