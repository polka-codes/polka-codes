import { expect, it } from 'bun:test'
import { compileWorkflow, linkWorkflows } from '../index.js'
import type { Selection } from '../program.js'
import { err, ok } from '../result.js'
import { unwrap } from '../unwrap.test.js'
import { type Request, WorkflowRun } from './index.js'

const catalog = {
  modelTiers: new Set(['advanced', 'lite'] as const),
  tools: new Set(['read', 'write']),
  native: new Map([['system/task', null]]),
}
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
  expect(limit.request.tolerate).toBeFalsy()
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

const review = `name: main
steps:
  - each: { models: advanced, limit: 3 }
    async: true
    id: reviews
    do:
      - prompt: Review
        input: { item: $item, index: $index }
  - prompt: Summarize
    input: $reviews`

it('pins model choices across reconciliation, capacity-limited dispatch and reverse completion', () => {
  let run = WorkflowRun.start(setup(review), 'review', null)
  const [selection] = visits(run)
  expect(selection.request.operation).toEqual({ op: 'selectModels', tier: 'advanced', limit: 3 })
  run = restart(run)
  expect(visits(run)).toEqual([{ status: 'reconcile', request: selection.request }])
  const refs = ['private-a', 'private-b', 'private-c']
  run.settle(selection.request.id, ok(refs))
  const first = visits(run, 2)
  expect(first).toHaveLength(2)
  run.settle(first[1].request.id, ok('second'))
  run = restart(run)
  expect(visits(run)).toEqual([{ status: 'reconcile', request: first[0].request }])
  run.settle(first[0].request.id, ok('first'))
  const [last] = visits(run, 2)
  for (const [i, { request }] of [...first, last].entries()) {
    expect(request.operation).toMatchObject({
      op: 'prompt',
      extra: { item: i, index: i },
      selection: { model: 'advanced', modelRef: refs[i] },
    })
    expect(JSON.stringify(request.progress)).not.toContain('private-')
  }
  run.settle(last.request.id, ok('third'))
  const [summary] = visits(run)
  expect(summary.request.operation).toMatchObject({ op: 'prompt', extra: ['first', 'second', 'third'], selection: { model: 'default' } })
  expect(JSON.stringify(summary)).not.toContain('private-')
})

it('does not dispatch reviewers for invalid host choices', () => {
  const runtime = setup(review)
  for (const reply of [[], ['private-a', 'private-a'], [' '], [1], ['a', 'b', 'c', 'd']]) {
    const run = WorkflowRun.start(runtime, 'review', null)
    run.settle(visits(run)[0].request.id, ok(reply))
    const result = run.next()
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('advanced') })
    expect(JSON.stringify(result)).not.toContain('private-a')
  }
})

it('resumes serial model results in order when the next label suspends', () => {
  const runtime = setup(`name: main
steps:
  - each: { models: advanced, limit: 2 }
    label: $index + " reviewer"
    do: [{prompt: Review}]`)
  let run = WorkflowRun.start(runtime, 'run', null)
  run.settle(visits(run)[0].request.id, ok(['a', 'b']))
  for (const [index, ref] of ['a', 'b'].entries()) {
    const [{ request }] = visits(run)
    expect(request.operation).toMatchObject({ op: 'evaluate', bindings: { $index: index } })
    run = restart(run)
    run.settle(request.id, ok(String(index)))
    const [reviewer] = visits(run)
    expect(reviewer.request.operation).toMatchObject({ op: 'prompt', selection: { modelRef: ref } })
    run.settle(reviewer.request.id, ok(index))
  }
  expect(run.next()).toEqual(ok([0, 1]))
})

it('scopes serial choices across nested workflows, overrides and ordinary loops', () => {
  const run = WorkflowRun.start(
    setup(
      `name: main
model: standard
steps:
  - each: {models: advanced, limit: 2}
    do:
      - each: [x]
        do: [repo/child]
      - each: {models: lite, limit: 1}
        do: [system/task]
      - prompt: Override
        model: advanced
      - prompt: Restore
        effort: high
      - repo/leaf: {}
        model: advanced
  - repo/child: { preferred: lite }`,
      'name: child\nmodel: $input.preferred\nsteps: [repo/leaf]',
      'name: leaf\nmodel: vision\nprompt: Inspect',
    ),
    'run',
    null,
  )
  const selections = []
  for (;;) {
    const batch = run.next()
    if (!Array.isArray(batch)) {
      expect(batch).toEqual(ok('done'))
      break
    }
    const { id, operation: op } = batch[0].request
    if (op.op === 'selectModels') run.settle(id, ok(op.tier === 'advanced' ? ['a', 'b'] : ['inner']))
    else {
      if (op.op === 'prompt') selections.push(op.selection)
      else if (op.op === 'native') selections.push(op.invocation.selection)
      else throw new Error(op.op)
      run.settle(id, ok('done'))
    }
  }
  expect(selections).toEqual([
    ...['a', 'b'].flatMap<Selection>((modelRef) => [
      { model: 'advanced', modelRef },
      { model: 'lite', modelRef: 'inner' },
      { model: 'advanced' },
      { model: 'advanced', modelRef, effort: 'high' },
      { model: 'advanced' },
    ]),
    { model: 'vision' },
  ])
})

it('never synthesizes a required failed or cancelled review', () => {
  const runtime = setup(review)
  for (const cancel of [true, false]) {
    const run = WorkflowRun.start(runtime, 'review', null)
    run.settle(visits(run)[0].request.id, ok(['one', 'two']))
    const [first] = visits(run)
    if (cancel) run.cancel('cancelled')
    else run.settle(first.request.id, err('route unavailable'))
    expect(restart(run).next()).toMatchObject({
      success: false,
      error: expect.stringContaining(cancel ? 'cancelled' : 'route unavailable'),
    })
  }
})

it('selects only at executed literal model sources', () => {
  const run = WorkflowRun.start(
    setup(`name: main
steps:
  - each: {models: advanced, limit: 1}
    if: false
    do: [system/task]
  - each: [{models: advanced, limit: 2}]
    do: [{prompt: Inspect, input: $item}]
  - each: $input
    do: [system/task]`),
    'run',
    { models: 'advanced', limit: 1 },
  )
  const [{ request }] = visits(run)
  expect(request.operation).toMatchObject({ op: 'prompt', extra: { models: 'advanced', limit: 2 } })
  run.settle(request.id, ok(null))
  expect(run.next()).toMatchObject({ success: false, error: expect.stringContaining('Expected a list') })
})

it('keeps hook execution on its owner model across an async model loop', () => {
  const run = WorkflowRun.start(
    setup(`name: main
model: lite
hooks:
  inspect: [{prompt: Check}]
steps:
  - each: {models: advanced, limit: 1}
    async: true
    do: [{hook: inspect}]`),
    'run',
    null,
  )
  run.settle(visits(run)[0].request.id, ok(['private-a']))
  const [hook] = visits(run)
  expect(hook.request.operation.op).toBe('hook')
  run.settle(hook.request.id, ok(1))
  expect(visits(run)[0].request.operation).toMatchObject({ op: 'prompt', selection: { model: 'lite' } })
})

it('keeps specialist settings and distinguishes inherited skills from an explicit empty list', () => {
  const runtime = setup('name: main\nsteps: [{prompt: First}, {prompt: Second, skills: []}]')
  const selection = { model: 'lite' as const }
  const run = WorkflowRun.start(runtime, 'specialist', null, { readonly: true, selection })
  const resumed = restart(run)
  const [first] = visits(resumed)
  expect(first.request.operation).toMatchObject({ op: 'prompt', skills: undefined })
  expect(first.request).toMatchObject({ readonly: true, operation: { selection } })
  resumed.settle(first.request.id, ok('done'))
  const [second] = visits(resumed)
  expect(second.request.operation).toMatchObject({ op: 'prompt', skills: [], selection })
})

it('retains handled child failures while deferring a sibling that was never dispatched', () => {
  const runtime = setup(
    `name: main
steps:
  - repo/review: first
    async: true
    onError: continue
    id: a
  - repo/review: second
    async: true
    id: b
  - await: [$a, $b]`,
    'name: review\nsteps: [{prompt: Inspect}]',
  )
  const run = WorkflowRun.start(runtime, 'reviews', null)
  const [first, second] = visits(run, 2)
  expect(first.request.tolerate).toBe(true)
  expect(second.request.tolerate).toBeFalsy()
  run.retry(second.request.id)
  const resumed = restart(run)
  expect(visits(resumed, 2)).toEqual([{ status: 'reconcile', request: first.request }])
  resumed.settle(first.request.id, err('invalid answer'))
  expect(visits(resumed, 2)).toEqual([second])
  resumed.settle(second.request.id, ok('accepted'))
  expect(resumed.next()).toEqual(ok([{ ok: false, error: expect.stringContaining('invalid answer') }, 'accepted']))
})

it('lets a host prioritize a ready parent over sleeping children without issuing deferred waits on resume', () => {
  const runtime = setup(
    `name: main
steps:
  - repo/long: null
    async: true
  - repo/short: null
    async: true
  - prompt: Work`,
    'name: long\nsteps: [{sleep: 1h}]',
    'name: short\nsteps: [{sleep: 10s}]',
  )
  const run = WorkflowRun.start(runtime, 'run', null)
  const batch = run.next(2, { allReady: true })
  if (!Array.isArray(batch)) throw new Error('Expected runnable work')
  expect(batch.map(({ request }) => request.operation.op)).toEqual(['sleep', 'sleep', 'prompt'])
  const [long, short, work] = batch
  run.retry(long.request.id)
  run.retry(short.request.id)
  const resumed = restart(run)
  expect(visits(resumed, 2)).toEqual([{ status: 'reconcile', request: work.request }])
  resumed.settle(work.request.id, ok('done'))
  expect(visits(resumed, 2)).toEqual([long, short])
})

it('does not let a loop handle an unobserved native child failure after launch', () => {
  const runtime = setup(`name: main
steps:
  - each: [a]
    onError: continue
    do:
      - system/task: null
        async: true
      - prompt: Work`)
  const run = WorkflowRun.start(runtime, 'run', null)
  const [child, work] = visits(run, 2)
  expect(work.request.tolerate).toBe(true)
  expect(child.request.tolerate).toBeFalsy()
  run.settle(child.request.id, err('unavailable'))
  run.settle(work.request.id, ok('done'))
  expect(run.next()).toEqual(err('unavailable'))
})
