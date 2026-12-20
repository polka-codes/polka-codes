import { mock } from 'bun:test'
import {
  type AgentModelRound,
  type AgentToolRegistry,
  createContext,
  type JsonModelMessage,
  type JsonResponseMessage,
  type WorkflowTools,
} from '@polka-codes/core'
import type { CliToolRegistry } from '../workflow-tools'

export function formatModelRequest({ systemPrompt, messages, tools }: AgentToolRegistry['generateText']['input']): string {
  const parts = messages.map(({ role, content }) => {
    const text =
      typeof content === 'string' ? content : content.map((part) => (part.type === 'text' ? part.text : JSON.stringify(part))).join('\n\n')
    return `## ${role}\n\n${text}`
  })
  const toolNames = Object.keys(tools)
  return [systemPrompt && `## system\n\n${systemPrompt}`, ...parts, `## tools\n\n${toolNames.length ? toolNames.join(', ') : '(none)'}`]
    .filter(Boolean)
    .join('\n\n')
}

export function createAgentModelRound(responseMessages: JsonResponseMessage[], requestMessages: JsonModelMessage[] = []): AgentModelRound {
  return { requestMessages, responseMessages }
}

export function jsonModelRound(output: Record<string, unknown>, messages: JsonModelMessage[] = []): AgentModelRound {
  return createAgentModelRound([{ role: 'assistant', content: JSON.stringify(output) }], messages)
}

type Tools = WorkflowTools<CliToolRegistry>

export function createWorkflowTestContext() {
  const tools = {
    executeCommand: mock<Tools['executeCommand']>(),
    input: mock<Tools['input']>(),
    generateText: mock<Tools['generateText']>(),
    taskEvent: mock<Tools['taskEvent']>(),
    getMemoryContext: mock<Tools['getMemoryContext']>().mockResolvedValue(''),
    updateMemory: mock<Tools['updateMemory']>(),
    readMemory: mock<Tools['readMemory']>(),
    listMemoryTopics: mock<Tools['listMemoryTopics']>(),
    printChangeFile: mock<Tools['printChangeFile']>(),
    createCommit: mock<Tools['createCommit']>(),
    confirm: mock<Tools['confirm']>(),
    select: mock<Tools['select']>(),
    readFile: mock<Tools['readFile']>(),
    writeToFile: mock<Tools['writeToFile']>(),
    createPullRequest: mock<Tools['createPullRequest']>(),
    invokeTool: mock<Tools['invokeTool']>(),
    listTodoItems: mock<Tools['listTodoItems']>(),
    getTodoItem: mock<Tools['getTodoItem']>(),
    updateTodoItem: mock<Tools['updateTodoItem']>(),
    runAgent: mock<Tools['runAgent']>(),
  } satisfies Tools

  const logger = {
    info: mock(() => {}),
    error: mock(() => {}),
    warn: mock(() => {}),
    debug: mock(() => {}),
  }

  return { context: createContext<CliToolRegistry>(tools, undefined, logger), tools, logger }
}
