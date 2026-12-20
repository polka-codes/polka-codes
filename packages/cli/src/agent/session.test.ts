import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWorkflowTestContext } from '../test/workflow-fixtures'
import { resolveAgentConfig } from './config'
import { AutonomousAgent } from './orchestrator'
import { acquireSession } from './session'

test('simultaneous startup has a single session owner', async () => {
  const sessionId = randomUUID()
  const attempts = await Promise.allSettled([acquireSession(sessionId), acquireSession(sessionId)])
  for (const attempt of attempts) {
    if (attempt.status === 'fulfilled') await attempt.value.release()
  }
  expect(attempts.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected'])
})

test('failed startup and repeated cleanup cannot release a different agent’s session', async () => {
  const workingDir = await mkdtemp(join(tmpdir(), 'polka-session-'))
  const sessionId = randomUUID()
  const config = resolveAgentConfig({})
  const createAgent = () =>
    new AutonomousAgent(config, {
      ...createWorkflowTestContext().context,
      sessionId,
      workingDir,
      stateDir: join(workingDir, '.polka', 'agent-state'),
      workflowInput: { interactive: false, additionalTools: {} },
    })
  const signals = ['SIGINT', 'SIGTERM', 'uncaughtException', 'unhandledRejection'] as const
  const listenerCounts = () => signals.map((signal) => process.listenerCount(signal))
  const before = listenerCounts()
  const first = createAgent()
  const second = createAgent()
  const third = createAgent()
  try {
    const starts = await Promise.allSettled([first.initialize(), first.initialize()])
    expect(starts.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected'])
    await expect(second.initialize()).rejects.toThrow('Session conflict')
    await second.cleanup()
    await expect(third.initialize()).rejects.toThrow('Session conflict')
    await first.cleanup()
    await second.initialize()
    await first.cleanup()
    await expect(third.initialize()).rejects.toThrow('Session conflict')
  } finally {
    await first.cleanup()
    await second.cleanup()
    await third.cleanup()
    await rm(workingDir, { recursive: true, force: true })
  }
  expect(listenerCounts()).toEqual(before)
})
