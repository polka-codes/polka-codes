import { beforeEach, describe, expect, mock, test } from 'bun:test'
import type { ExitReason } from '@polka-codes/core'
import { createScriptingApi, type ScriptingApiDependencies } from './api'
import type { WorkflowProgressEvent } from './workflow-events'

const structuredFailure: { success: false; reason: string; summaries: string[]; errorType: 'provider' } = {
  success: false,
  reason: 'provider exploded',
  summaries: [],
  errorType: 'provider',
}

type WorkflowRunner = NonNullable<ScriptingApiDependencies['runWorkflow']>

const runWorkflow = mock<WorkflowRunner>()
const api = createScriptingApi({ runWorkflow })

describe('scripting API', () => {
  beforeEach(() => {
    runWorkflow.mockReset().mockResolvedValue(structuredFailure)
  })

  test('keeps execution options separate from plan input and defaults to interactive mode', async () => {
    const onUsage = () => {}
    await api.plan({ planFile: 'plan.md', task: 'Update the plan', baseDir: '/project', onUsage })

    const [, workflowInput, options] = runWorkflow.mock.calls[0]
    expect(workflowInput).toMatchObject({ filePath: 'plan.md', task: 'Update the plan' })
    expect(options.context).toEqual({ baseDir: '/project' })
    expect(options.interactive).toBe(true)
    expect(options.onUsageMeterCreated).toBe(onUsage)
  })

  test('returns structured workflow failures and forwards stateless mode', async () => {
    const onEvent = () => {}
    const result = await api.code({
      task: 'Generate the requested file.',
      mode: 'direct',
      interactive: false,
      skipFix: true,
      fixCommand: 'cargo check --tests -p pallet-example',
      allowedWritePaths: ['tests/generated.rs'],
      stateless: true,
      onEvent,
    })

    expect(result).toEqual({
      ...structuredFailure,
      details: {
        writeAttempts: [],
        changedFiles: [],
      },
    })
    expect(runWorkflow).toHaveBeenCalledTimes(1)
    const [, workflowInput, options] = runWorkflow.mock.calls[0]
    expect(workflowInput).toMatchObject({
      task: 'Generate the requested file.',
      mode: 'direct',
      skipFix: true,
      fixCommand: 'cargo check --tests -p pallet-example',
      allowedWritePaths: ['tests/generated.rs'],
      stateless: true,
    })
    expect(options).toMatchObject({
      commandName: 'code',
      errorResult: 'structured',
      interactive: false,
    })
    expect(options.onEvent).not.toBe(onEvent)
  })

  test('returns direct non-interactive execution details collected from progress events', async () => {
    const forwardedEvents: WorkflowProgressEvent[] = []
    runWorkflow.mockImplementation(async (_workflow, _input, { onEvent }) => {
      await onEvent?.({ kind: 'write-attempted', path: 'tests/generated.rs' })
      await onEvent?.({ kind: 'write-finished', path: 'tests/generated.rs' })
      await onEvent?.({ kind: 'write-attempted', path: 'tests/blocked.rs' })
      await onEvent?.({
        kind: 'write-rejected',
        path: 'tests/blocked.rs',
        reason: 'outside allowedWritePaths',
      })
      await onEvent?.({ kind: 'fix-started', command: 'cargo test --no-run' })
      await onEvent?.({
        kind: 'fix-failed',
        command: 'cargo test --no-run',
        exitCode: 101,
        outputExcerpt: 'compile error',
      })
      return { success: false, reason: 'compile failed', summaries: ['Generated test.'] }
    })

    const result = await api.code({
      task: 'Generate the requested file.',
      mode: 'direct',
      interactive: false,
      allowedWritePaths: ['tests/generated.rs'],
      onEvent: (event) => {
        forwardedEvents.push(event)
      },
    })

    expect(forwardedEvents).toEqual([
      { kind: 'write-attempted', path: 'tests/generated.rs' },
      { kind: 'write-finished', path: 'tests/generated.rs' },
      { kind: 'write-attempted', path: 'tests/blocked.rs' },
      {
        kind: 'write-rejected',
        path: 'tests/blocked.rs',
        reason: 'outside allowedWritePaths',
      },
      { kind: 'fix-started', command: 'cargo test --no-run' },
      {
        kind: 'fix-failed',
        command: 'cargo test --no-run',
        exitCode: 101,
        outputExcerpt: 'compile error',
      },
    ])
    expect(result).toEqual({
      success: false,
      reason: 'compile failed',
      summaries: ['Generated test.'],
      details: {
        writeAttempts: [
          { path: 'tests/generated.rs', outcome: 'completed' },
          {
            path: 'tests/blocked.rs',
            outcome: 'rejected',
            reason: 'outside allowedWritePaths',
          },
        ],
        changedFiles: ['tests/generated.rs'],
        fix: {
          command: 'cargo test --no-run',
          status: 'failed',
          exitCode: 101,
          outputExcerpt: 'compile error',
        },
      },
    })
  })

  test('matches writes to the latest pending attempt and reports each changed path once', async () => {
    const path = 'src/output.ts'
    runWorkflow.mockImplementation(async (_workflow, _input, { onEvent }) => {
      await onEvent?.({ kind: 'write-attempted', path })
      await onEvent?.({ kind: 'write-attempted', path })
      await onEvent?.({ kind: 'write-rejected', path, reason: 'blocked' })
      await onEvent?.({ kind: 'write-finished', path })
      await onEvent?.({ kind: 'write-finished', path })
      await onEvent?.({ kind: 'write-rejected', path: 'other.ts', reason: 'outside project' })
      return { success: true, summaries: [] }
    })
    const result = await api.code({ task: 'Update output.', mode: 'direct', interactive: false })
    expect(result.details).toEqual({
      writeAttempts: [
        { path, outcome: 'completed' },
        { path, outcome: 'rejected', reason: 'blocked' },
        { path, outcome: 'completed' },
        { path: 'other.ts', outcome: 'rejected', reason: 'outside project' },
      ],
      changedFiles: [path],
    })
  })

  test('task returns terminal errors without requiring an event callback', async () => {
    const terminalError: ExitReason = {
      type: 'Error',
      error: {
        message: 'provider exploded',
        stack: 'ProviderError: provider exploded',
      },
      messages: [],
    }
    runWorkflow.mockImplementation(async () => terminalError)

    const result: ExitReason = await api.task({
      task: 'Do the task.',
      interactive: false,
    })

    expect(result).toEqual(terminalError)
    expect(runWorkflow).toHaveBeenCalledTimes(1)
    expect(runWorkflow.mock.calls[0][2]).toMatchObject({
      commandName: 'task',
      errorResult: 'exitReason',
      interactive: false,
    })
    expect(runWorkflow.mock.calls[0][2].onEvent).toBeUndefined()
  })

  test('forwards progress callback for all public workflow APIs', async () => {
    const apiCalls: Array<[string, (onEvent: () => void) => Promise<unknown>]> = [
      ['commit', (onEvent) => api.commit({ interactive: false, onEvent })],
      ['pr', (onEvent) => api.createPr({ interactive: false, onEvent })],
      ['review', (onEvent) => api.reviewCode({ interactive: false, onEvent })],
      ['fix', (onEvent) => api.fix({ interactive: false, onEvent })],
      ['task', (onEvent) => api.task({ task: 'Do the task.', interactive: false, onEvent })],
      ['plan', (onEvent) => api.plan({ task: 'Plan the task.', interactive: false, onEvent })],
    ]

    for (const [commandName, callApi] of apiCalls) {
      runWorkflow.mockClear()
      const onEvent = () => {}
      await callApi(onEvent)
      expect(runWorkflow).toHaveBeenCalledTimes(1)
      const [, , options] = runWorkflow.mock.calls[0]
      expect(options).toMatchObject({
        commandName,
        interactive: false,
        onEvent,
      })
    }
  })
})
