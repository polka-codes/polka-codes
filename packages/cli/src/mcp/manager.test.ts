import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { McpManager } from './manager'

test('discovers only enabled MCP tools, dispatches results, and clears tools on disconnect', async () => {
  const manager = new McpManager()
  try {
    await manager.connectToServer('fixture', {
      command: process.execPath,
      args: [fileURLToPath(new URL('./test-fixtures/tool-server.mjs', import.meta.url))],
      tools: { disabled: false, enabled: true, configured: { provider: 'test', model: 'test' } },
    })

    const tools = manager.getFullToolInfos()
    const enabledNames = ['fixture/configured', 'fixture/enabled', 'fixture/unspecified']
    expect(tools.map((tool) => tool.name).sort()).toEqual(enabledNames)
    expect(manager.hasTool('fixture/disabled')).toBe(false)
    expect(await manager.invokeTool('fixture/disabled', {})).toMatchObject({
      success: false,
      message: { type: 'error-text', value: 'Tool not found: fixture/disabled' },
    })
    for (const name of enabledNames) {
      expect(await manager.invokeTool(name, {})).toEqual({
        success: true,
        message: { type: 'text', value: name.replace('fixture/', '') },
      })
    }
    expect(await manager.invokeTool('fixture/enabled', { fail: true })).toEqual({
      success: false,
      message: { type: 'error-text', value: 'Fixture tool failed' },
    })
  } finally {
    await manager.disconnectAll()
  }

  expect(manager.getFullToolInfos()).toEqual([])
  expect(manager.hasTool('fixture/enabled')).toBe(false)
})
