import { createWorkflowTestContext } from '../test/workflow-fixtures'
import { type CliWorkflowContext, Priority, type Task } from './types'

export function createAgentTestContext(workingDir: string, sessionId = crypto.randomUUID()) {
  const { context: base, tools } = createWorkflowTestContext()
  const context: CliWorkflowContext = {
    ...base,
    workingDir,
    sessionId,
    workflowInput: { interactive: false, additionalTools: {}, config: { loadRules: { 'AGENTS.md': false, 'CLAUDE.md': false } } },
  }
  return { context, tools }
}

export function createTask(overrides: Partial<Task> = {}): Task {
  return {
    id: crypto.randomUUID(),
    title: 'Test task',
    description: 'Test description',
    type: 'bugfix',
    priority: Priority.MEDIUM,
    complexity: 'medium',
    estimatedTime: 30,
    status: 'pending',
    workflow: 'code',
    workflowInput: {},
    dependencies: [],
    files: [],
    createdAt: Date.now(),
    retryCount: 0,
    ...overrides,
  }
}
