import { expect, it } from 'bun:test'
import { compileWorkflow, linkWorkflows } from '../index.js'
import { err, ok } from '../result.js'
import { unwrap } from '../unwrap.test.js'
import { type Request, WorkflowRun } from './index.js'

const catalog = { tools: new Set(['read', 'write']), native: new Map([['system/task', null]]) }
function setup(...sources: string[]) {
  const definitions = sources.map((source) => ({ source: 'repo' as const, program: unwrap(compileWorkflow(source)) }))
  return { bundle: unwrap(linkWorkflows('repo/main', definitions, catalog)), pollTimeoutMs: 60000, catalog }
}

function visits(run: WorkflowRun, capacity = 1) {
  const batch = run.next(capacity)
  if (!Array.isArray(batch)) throw new Error(JSON.stringify(batch))
  return batch
}

function restart(run: WorkflowRun) {
  return WorkflowRun.resume(run.snapshot(), { catalog })
}

it('preserves nested and parallel effects, joins in source order and pins the linked program', () => {
  function drive(resume: boolean) {
    const runtime = setup(
      `name: main
steps:
  - repo/job: first
    async: true
    id: a
  - system/task: second
    async: true
    id: b
  - await: [$a, $b]
  - tool: write
    input: $`,
      'name: job\nsteps: [repo/read]',
      'name: read\nsteps: [{tool: read, input: $input}]',
    )
    let run = WorkflowRun.start(runtime, 'run', 'first')
    const trace: Request[] = []
    const [first, second] = visits(run, 2)
    expect(first.request.workflow).toBe('repo/read')
    expect(second.request.operation.op).toBe('native')
    trace.push(first.request, second.request)
    run.settle(second.request.id, ok('B'))
    if (resume) {
      runtime.bundle.programs['repo/main'].steps.length = 0
      run = restart(run)
      expect(visits(run)).toEqual([{ status: 'reconcile', request: first.request }])
    }
    run.settle(first.request.id, ok('A'))
    if (resume) run = restart(run)
    const [write] = visits(run)
    expect(write.request.operation).toEqual({ op: 'tool', tool: 'write', input: ['A', 'B'] })
    trace.push(write.request)
    run.settle(write.request.id, ok('saved'))
    if (resume) run = restart(run)
    expect(run.next()).toEqual(ok('saved'))
    return trace
  }
  expect(drive(true)).toEqual(drive(false))
})

it('holds approvals and uncertain writes until the host confirms their outcome', () => {
  const runtime = setup('name: main\nsteps: [{confirm: "Publish?"}, {tool: write}, {tool: read}]')
  let run = WorkflowRun.start(runtime, 'run', null)
  const [approval] = visits(run)
  run.pause(approval.request.id)
  run = restart(run)
  expect(visits(run)).toEqual([{ status: 'paused', request: approval.request }])
  run.settle(approval.request.id, ok(true))
  const [write] = visits(run)
  run = restart(run)
  expect(visits(run)).toEqual([{ status: 'reconcile', request: write.request }])
  run.retry(write.request.id)
  expect(visits(run)).toEqual([write])
  run = restart(run)
  run.settle(write.request.id, ok('receipt'))
  expect(() => run.settle(write.request.id, ok('duplicate'))).toThrow('No outstanding')
  expect(visits(restart(run))[0].request.operation).toMatchObject({ op: 'tool', tool: 'read' })
})

it('cancels before a dependent operation and never runs it on resume', () => {
  const run = WorkflowRun.start(setup('name: main\nsteps: [{tool: read},{tool: write}]'), 'run', null)
  run.settle(visits(run)[0].request.id, ok('value'))
  run.cancel()
  expect(restart(run).next()).toEqual(err('Workflow cancelled'))
})

it('keeps loop budgets and terminal failures across recovery', () => {
  const runtime = setup('name: main\nsteps: [{repeat: [{tool: read}], until: false, maxIterations: 2}, {tool: write}]')
  function drive(resume: boolean, fail: boolean) {
    let run = WorkflowRun.start(runtime, 'run', null)
    const trace: string[] = []
    for (let i = 0; i < 5; i++) {
      const batch = run.next()
      if (!Array.isArray(batch)) return { trace, result: batch }
      const [{ request }] = batch
      trace.push(request.operation.op)
      run.settle(request.id, fail ? err('failed') : ok(false))
      if (resume) run = restart(run)
    }
    throw new Error('Loop did not terminate')
  }
  for (const fail of [false, true]) {
    const outcome = drive(true, fail)
    expect(outcome).toEqual(drive(false, fail))
    expect(outcome).toEqual(
      fail ? { trace: ['tool'], result: err('failed') } : { trace: ['tool', 'tool', 'limit'], result: err('Retry declined') },
    )
  }
})

it('honors a declined child retry after reconciling an outstanding sibling', () => {
  const runtime = setup(
    `name: main
steps:
  - repo/job: null
    async: true
    onError: continue
    id: job
  - system/task: null
    async: true
    id: other
  - await: [$job, $other]
  - tool: write`,
    'name: job\nsteps: [{repeat: [{set: {done: false}}], until: false, maxIterations: 1}]\nstate: {done: false}',
  )
  let run = WorkflowRun.start(runtime, 'run', null)
  const [limit, sibling] = visits(run, 2)
  expect(limit.request.operation.op).toBe('limit')
  run.settle(limit.request.id, ok(false))
  run = restart(run)
  expect(visits(run)).toEqual([{ status: 'reconcile', request: sibling.request }])
  run.settle(sibling.request.id, ok('receipt'))
  expect(restart(run).next()).toEqual(err('Retry declined'))
})

it('rejects incompatible state before returning an effect', () => {
  const run = WorkflowRun.start(setup('name: main\nsteps: [{tool: write}]'), 'run', null)
  expect(() => run.next(0)).toThrow('capacity')
  visits(run)
  const snapshot = run.snapshot()
  expect(() => WorkflowRun.resume({ ...snapshot, version: 2 })).toThrow('version')
  snapshot.root.frames[0].pc = 42
  expect(() => WorkflowRun.resume(snapshot)).toThrow('frame')
  expect(visits(run)[0].status).toBe('reconcile')
})

it('keeps a declined child decision terminal when a concurrent failure unwinds its parent', () => {
  const runtime = setup(
    'name: main\nsteps: [{repo/group: null, onError: continue}, {tool: write}]',
    'name: group\nsteps: [{repo/job: null, async: true}, {tool: read}]',
    'name: job\nsteps: [{confirm: Proceed}]',
  )
  const run = WorkflowRun.start(runtime, 'run', null)
  const [decision, read] = visits(run, 2)
  run.settle(decision.request.id, ok(false))
  run.settle(read.request.id, err('read failed'))
  const failure = run.next()
  expect(failure).toMatchObject({ success: false, error: expect.stringContaining('Confirmation declined') })
  expect(restart(run).next()).toEqual(failure)
})

it('retains host guidance for a single extra iteration', () => {
  const runtime = setup('name: main\nsteps: [{repeat: [{prompt: Inspect}], until: $.done, maxIterations: 1}]')
  let run = WorkflowRun.start(runtime, 'run', null)
  run.settle(visits(run)[0].request.id, ok({ done: false }))
  const limit = visits(run)[0].request
  expect(limit.operation).toMatchObject({ op: 'limit', canGuide: true })
  run.settle(limit.id, ok({ action: 'retry', instruction: 'Check tests' }))
  run = restart(run)
  const prompt = visits(run)[0].request
  expect(prompt.guidance).toEqual(['Check tests'])
  run.settle(prompt.id, ok({ done: true }))
  expect(run.next()).toEqual(ok({ done: true }))
})

it('pins tool groups and requires the host hook handler on resume', () => {
  const groups = new Map([['files', ['read']]])
  const host = { catalog: { ...catalog, groups }, finishHook: () => ok(null) }
  const program = unwrap(compileWorkflow('name: main\ntools: [files]\nprompt: Inspect'))
  const bundle = unwrap(linkWorkflows('repo/main', [{ source: 'repo', program }], host.catalog))
  const run = WorkflowRun.start({ bundle, ...host, pollTimeoutMs: 1000 }, 'run', null)
  groups.set('files', ['write'])
  expect(() => WorkflowRun.resume(run.snapshot())).toThrow('hook handler')
  expect(visits(WorkflowRun.resume(run.snapshot(), host))[0].request.operation).toMatchObject({ tools: ['read'] })
})
