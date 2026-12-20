import { expect, test } from 'bun:test'
import { createContext } from '@polka-codes/core'
import { resolveAgentConfig } from '../config'
import { createTask } from '../test-fixtures'
import { type AgentConfig, Priority } from '../types'
import { ApprovalManager } from './approval'

function manager(level: AgentConfig['approval']['level'] = 'destructive') {
  return new ApprovalManager(createContext({}).logger, resolveAgentConfig({ approval: { level } }))
}

const trivial = createTask({ priority: Priority.TRIVIAL, estimatedTime: 5 })

test('only safe, trivial tasks within the time limit qualify for auto-approval', () => {
  const approval = manager()
  expect(approval.requiresApproval(trivial)).toBe(false)
  for (const overrides of [
    { estimatedTime: 6 },
    { priority: Priority.LOW },
    { type: 'delete' as const },
    { files: Array(11).fill('file.ts') },
    { description: 'Remove the test folder' },
  ]) {
    expect(approval.requiresApproval({ ...trivial, ...overrides })).toBe(true)
  }
})

test('explicit approval levels override auto-approval', () => {
  expect(manager('none').requiresApproval(createTask({ type: 'delete' }))).toBe(false)
  expect(manager('all').requiresApproval(trivial)).toBe(true)
  expect(manager('commits').requiresApproval({ ...trivial, type: 'commit' })).toBe(true)
  expect(manager('commits').requiresApproval(trivial)).toBe(false)
})
