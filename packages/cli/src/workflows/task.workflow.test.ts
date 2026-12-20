import { describe, expect, test } from 'bun:test'
import { type AgentToolRegistry, createContext, type FullToolInfo, search } from '@polka-codes/core'
import { z } from 'zod'
import { formatModelRequest } from '../test/workflow-fixtures'
import { taskWorkflow } from './task.workflow'

describe('taskWorkflow tool permissions', () => {
  test.each([true, false])('enforces the advertised tool set at dispatch with readonly=%s', async (readonly) => {
    const externalNames = ['fixture/delete_file', 'fixture/unknown']
    const mcpTools: FullToolInfo[] = externalNames.map((name) => ({
      name,
      description: name,
      parameters: z.object({}),
      handler: async () => ({ success: true, message: { type: 'text', value: name } }),
    }))
    const advertised: string[][] = []
    const dispatched: string[] = []
    const context = createContext<AgentToolRegistry>({
      taskEvent: async () => {},
      generateText: async (input) => {
        advertised.push(Object.keys(input.tools))
        return {
          requestMessages: input.messages,
          responseMessages: [
            {
              role: 'assistant',
              content:
                advertised.length === 1
                  ? externalNames.map((toolName, index) => ({ type: 'tool-call' as const, toolCallId: String(index), toolName, input: {} }))
                  : 'Done',
            },
          ],
        }
      },
      invokeTool: async ({ toolName }) => {
        dispatched.push(toolName)
        return { success: true, message: { type: 'text', value: toolName } }
      },
    })

    const result = await taskWorkflow(
      {
        task: 'Inspect the project.',
        readonly,
        interactive: false,
        additionalTools: { search, mcpTools },
        config: { loadRules: { 'AGENTS.md': false, 'CLAUDE.md': false }, rules: 'Use bun.' },
      },
      context,
    )

    expect(result.type).toBe('Exit')
    expect(advertised).toHaveLength(2)
    for (const names of advertised) {
      expect(names).toContain('readFile')
      expect(names).toContain('searchFiles')
      expect(names).toContain('search')
      for (const name of [...externalNames, 'writeToFile', 'executeCommand']) {
        expect(names.includes(name)).toBe(!readonly)
      }
    }
    expect(dispatched).toEqual(readonly ? [] : externalNames)
  })
})

for (const readonly of [false, true]) {
  test(`builds the task request with readonly and JSON mode set to ${readonly}`, async () => {
    let request: string | undefined
    const context = createContext<AgentToolRegistry>({
      taskEvent: async () => {},
      invokeTool: async () => {
        throw new Error('Unexpected tool call')
      },
      generateText: async (input) => {
        request = formatModelRequest(input)
        return {
          requestMessages: input.messages,
          responseMessages: [{ role: 'assistant', content: readonly ? '["src/index.ts"]' : 'Done.' }],
        }
      },
    })
    const result = await taskWorkflow(
      {
        task: 'List the entry points.',
        readonly,
        jsonMode: readonly,
        interactive: false,
        additionalTools: {},
        config: { loadRules: { 'AGENTS.md': false, 'CLAUDE.md': false }, rules: 'Inspect packages before root scripts.' },
      },
      context,
    )
    expect(result.type).toBe('Exit')
    expect(request).toMatchSnapshot()
  })
}
