import { beforeEach, describe, expect, test } from 'bun:test'
import type { ExitReason } from '@polka-codes/core'
import { createScriptingApi, type ScriptingApi, type ScriptingApiDependencies } from './api'
import type { WorkflowProgressEvent } from './workflow-events'

const structuredFailure: { success: false; reason: string; summaries: string[]; errorType: 'provider' } = {
  success: false,
  reason: 'provider exploded',
  summaries: [],
  errorType: 'provider',
}

type WorkflowRunner = NonNullable<ScriptingApiDependencies['runWorkflow']>

type WorkflowRunnerCall = {
  workflowInput: unknown
  options: Parameters<WorkflowRunner>[2]
}

type WorkflowRunnerImplementation = (...args: Parameters<WorkflowRunner>) => Promise<unknown>

function createRecordingWorkflowRunner() {
  let implementation: WorkflowRunnerImplementation = async () => structuredFailure
  const calls: WorkflowRunnerCall[] = []

  const runWorkflow = (async (...args: Parameters<WorkflowRunner>) => {
    const [, workflowInput, options] = args
    calls.push({ workflowInput, options })

    return implementation(...args)
  }) as WorkflowRunner

  return {
    calls,
    runWorkflow,
    reset() {
      calls.length = 0
      implementation = async () => structuredFailure
    },
    respondWith(nextImplementation: WorkflowRunnerImplementation) {
      implementation = nextImplementation
    },
  }
}

let api: ScriptingApi
let workflowRunner: ReturnType<typeof createRecordingWorkflowRunner>

describe('scripting API', () => {
  beforeEach(() => {
    workflowRunner = createRecordingWorkflowRunner()
    api = createScriptingApi({ runWorkflow: workflowRunner.runWorkflow })
  })

  test('keeps execution options separate from plan input and defaults to interactive mode', async () => {
    const onUsage = () => {}
    await api.plan({ planFile: 'plan.md', task: 'Update the plan', baseDir: '/project', onUsage })

    const { workflowInput, options } = workflowRunner.calls[0]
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
    expect(workflowRunner.calls).toHaveLength(1)

    const call = workflowRunner.calls[0]
    if (!call) {
      throw new Error('runWorkflow was not called')
    }
    expect(call.workflowInput).toMatchObject({
      task: 'Generate the requested file.',
      mode: 'direct',
      skipFix: true,
      fixCommand: 'cargo check --tests -p pallet-example',
      allowedWritePaths: ['tests/generated.rs'],
      stateless: true,
    })
    expect(call.options).toMatchObject({
      commandName: 'code',
      errorResult: 'structured',
      interactive: false,
    })
    expect(call.options.onEvent).not.toBe(onEvent)
  })

  test('returns direct non-interactive execution details collected from progress events', async () => {
    const forwardedEvents: WorkflowProgressEvent[] = []
    workflowRunner.respondWith(async (...args) => {
      const options = args[2]
      await options.onEvent?.({ kind: 'write-attempted', path: 'tests/generated.rs' })
      await options.onEvent?.({ kind: 'write-finished', path: 'tests/generated.rs' })
      await options.onEvent?.({ kind: 'write-attempted', path: 'tests/blocked.rs' })
      await options.onEvent?.({
        kind: 'write-rejected',
        path: 'tests/blocked.rs',
        reason: 'outside allowedWritePaths',
      })
      await options.onEvent?.({ kind: 'fix-started', command: 'cargo test --no-run' })
      await options.onEvent?.({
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

  test('task returns terminal errors without requiring an event callback', async () => {
    const terminalError: ExitReason = {
      type: 'Error',
      error: {
        message: 'provider exploded',
        stack: 'ProviderError: provider exploded',
      },
      messages: [],
    }
    workflowRunner.respondWith(async () => terminalError)

    const result: ExitReason = await api.task({
      task: 'Do the task.',
      interactive: false,
    })

    expect(result).toEqual(terminalError)
    expect(workflowRunner.calls).toHaveLength(1)
    expect(workflowRunner.calls[0]?.options).toMatchObject({
      commandName: 'task',
      errorResult: 'exitReason',
      interactive: false,
    })
    expect(workflowRunner.calls[0]?.options.onEvent).toBeUndefined()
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
      workflowRunner.reset()
      const onEvent = () => {}

      await callApi(onEvent)

      const call = workflowRunner.calls[0]
      if (!call) {
        throw new Error(`${commandName} did not call runWorkflow`)
      }
      expect(call.options).toMatchObject({
        commandName,
        interactive: false,
        onEvent,
      })
    }
  })
})
