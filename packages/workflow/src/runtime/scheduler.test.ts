import { expect, it } from 'bun:test'
import { linkWorkflows } from '../bundle.js'
import { compileWorkflow } from '../compiler.js'
import type { Value } from '../program.js'
import { err, ok, type Result } from '../result.js'
import { unwrap } from '../unwrap.test.js'
import type { Checkpoint, Runtime } from './execution.js'
import { settle, startWorkflow } from './interpreter.js'
import { nextVisits, type Visit } from './scheduler.js'

function setup(source: string, ...dependencies: string[]) {
  const definitions = [source, ...dependencies].map((s) => ({ source: 'repo' as const, program: unwrap(compileWorkflow(s)) }))
  const catalog = { tools: new Set(['read']), native: new Map([['system/task', null]]) }
  const runtime: Runtime = { bundle: unwrap(linkWorkflows('repo/main', definitions, catalog)), catalog, pollTimeoutMs: 60000 }
  let state: Checkpoint = startWorkflow(runtime, 'root', null)
  const advance = () => nextVisits(runtime, state, 2)
  function ready() {
    const batch = advance()
    if (!Array.isArray(batch)) throw new Error(JSON.stringify(batch))
    const ids = batch.map(({ request }) => request.id)
    state = JSON.parse(JSON.stringify(state))
    const replay = advance()
    if (!Array.isArray(replay)) throw new Error('Expected pending work on replay')
    expect(replay.map(({ request }) => request.id)).toEqual(ids)
    return replay
  }
  function only(operation: Visit['request']['operation']['op']) {
    const batch = ready()
    expect(batch.map(({ request }) => request.operation.op)).toEqual([operation])
    return batch[0]
  }
  return { ready, only, advance, activeCount: () => Object.keys(state.frames[0].children).length }
}

function finish({ checkpoint, request }: Visit, result: Result<Value>) {
  expect(settle(checkpoint, request.id, result)).toBe(true)
  expect(settle(checkpoint, request.id, result)).toBe(false)
}

it('stops an enclosing tolerant caller when a required hook fails at an implicit join', () => {
  const run = setup(
    `name: main
steps:
  - repo/publish: null
    onError: continue
  - prompt: Should not run
hooks:
  inspect:
    - repo/check: null
      async: true`,
    'name: publish\nsteps: [{ hook: inspect, onError: continue }]',
    'name: check\nsteps: [{ tool: read }]',
  )
  const [hook] = run.ready()
  expect(hook.request.operation.op).toBe('hook')
  finish(hook, ok(1))
  const [check] = run.ready()
  expect(check.request.operation.op).toBe('tool')
  finish(check, err('Missing review evidence'))
  expect(run.advance()).toMatchObject({ success: false, error: expect.stringContaining('Missing review evidence') })
})

it('yields before an entirely local launch loop can exhaust the Runner', () => {
  const run = setup(`name: main
state: {local: null}
steps:
  - each: ${JSON.stringify(Array.from({ length: 180 }, (_, i) => i))}
    async: true
    do: [{set: {local: $item}}]`)
  const result = run.advance()
  expect(Array.isArray(result) && result[0].request.operation.op).toBe('check')
})

it('keeps a long list of iterations waiting on the same handle out of the active tree', () => {
  const run = setup(
    `name: main
steps:
  - repo/seed: null
    async: true
    id: shared
  - each: [a,b,c,d,e,f,g,h,i]
    async: true
    do: [{tool: read, input: $shared}]`,
    'name: seed\nprompt: Inspect',
  )
  const [seed] = run.ready()
  expect(seed.request.operation.op).toBe('prompt')
  expect(run.activeCount()).toBeLessThanOrEqual(2)
})

it('counts local work across nested branches before yielding', () => {
  const items = JSON.stringify(Array.from({ length: 10 }, (_, i) => i))
  const run = setup(`name: main
state: {v: null}
steps:
  - each: ${items}
    async: true
    do:
      - each: ${items}
        async: true
        do: [{set: {v: $item}}]`)
  let result = run.advance()
  expect(Array.isArray(result) && result[0].request.operation.op).toBe('check')
  while (Array.isArray(result)) {
    for (const item of run.ready()) {
      expect(item.request.operation.op).toBe('check')
      finish(item, ok(null))
    }
    result = run.advance()
  }
  expect(result).toEqual(ok(Array.from({ length: 10 }, () => Array(10).fill(null))))
})

for (const jobFailed of [false, true])
  it(`drops pending operations when the caller handles a failed parent (child failed: ${jobFailed})`, () => {
    const run = setup(
      `name: main
steps:
  - repo/group: null
    onError: continue
  - tool: read
    input: after`,
      `name: group
steps:
  - repo/job: null
    async: true
  - tool: read
    input: failed`,
      'name: job\nsteps: [{tool: read, input: first}, {tool: read, input: cancelled}]',
    )
    const [job, owner] = run.ready()
    finish(job, jobFailed ? err('child failed') : ok(null))
    finish(owner, err('group failed'))
    expect(run.ready().map((v) => v.request.operation)).toEqual([{ op: 'tool', tool: 'read', input: 'after' }])
  })

for (const failed of ['a', 'b'])
  it(`handles one failure at the explicit join and cancels further work when ${failed} fails`, () => {
    const run = setup(
      `name: main
steps:
  - repo/job: a
    async: true
    id: a
  - repo/job: b
    async: true
    id: b
  - await: [$a,$b]
    onError: continue`,
      'name: job\nsteps: [{tool: read, input: $input},{tool: read, input: unreachable}]',
    )
    const [a, b] = run.ready()
    finish(a, failed === 'a' ? err('original') : ok('first'))
    finish(b, failed === 'b' ? err('original') : ok('second'))
    expect(run.advance()).toEqual(ok({ ok: false, error: 'original' }))
  })

it('preserves item progress and stops scheduling a failed group', () => {
  const run = setup(`name: main
steps:
  - each: [a,b,c,d]
    label: $item
    async: true
    do: [{tool: read, input: $item}]`)
  const [a, b] = run.ready()
  finish(a, err('read failed'))
  finish(b, ok(null))
  expect(run.advance()).toEqual(err('read failed'))
  expect(b.request).toMatchObject({ label: 'b', progress: [{ op: 'each', attempt: 2, total: 4, label: 'b' }] })
})

it('admits parent and child work together, orders results and recovers a completed sibling', () => {
  const run = setup(
    `name: main
steps:
  - repo/work: one
    id: first
    async: true
  - system/task: two
    id: second
    async: true
  - tool: read
    input: independent
    id: third
  - await: [$second, $first, $third]`,
    'name: work\nprompt: Inspect',
  )
  const [first, second] = run.ready()
  expect(first.request.operation).toMatchObject({ op: 'prompt', input: 'one' })
  expect(second.request.operation).toMatchObject({ op: 'native', invocation: { name: 'system/task', input: 'two' } })
  finish(second, ok('B'))
  const [pending, third] = run.ready()
  expect(pending.request.id).toBe(first.request.id)
  expect(third.request.operation).toEqual({ op: 'tool', tool: 'read', input: 'independent' })
  finish(third, ok('C'))
  finish(pending, ok('A'))
  expect(run.advance()).toEqual(ok(['B', 'A', 'C']))
})

it('shares captured handles with iterations, keeps their state private and records each failure in its own position', () => {
  const run = setup(
    `name: main
state: { seen: none }
steps:
  - repo/seed: null
    id: shared
    async: true
  - each: [a,b,c]
    async: true
    onError: continue
    id: tasks
    do:
      - set: { seen: $item }
      - tool: read
        input: [$shared, $state.seen]
return: [$tasks,$shared,$state.seen]`,
    'name: seed\nprompt: Inspect',
  )
  const [seed] = run.ready()
  finish(seed, ok('value'))
  const inputs: Value[] = []
  for (const batch of [2, 1]) {
    const ready = run.ready()
    expect(ready).toHaveLength(batch)
    for (const visit of ready) {
      const op = visit.request.operation
      if (op.op !== 'tool') throw new Error(op.op)
      inputs.push(op.input)
      finish(visit, inputs.length === 2 ? err('missing') : ok(inputs.length))
    }
  }
  expect(inputs).toEqual([
    ['value', 'a'],
    ['value', 'b'],
    ['value', 'c'],
  ])
  expect(run.advance()).toEqual(
    ok<Value>([
      [
        { ok: true, value: 1 },
        { ok: false, error: 'missing' },
        { ok: true, value: 3 },
      ],
      'value',
      'none',
    ]),
  )
})

it('joins unobserved launches and never tolerates a failed required decision', () => {
  const run = setup(
    'name: main\nsteps:\n  - repo/q: null\n    async: true\n    onError: continue\nreturn: done',
    'name: q\nsteps: [{confirm: "Ready?"}]',
  )
  const [question] = run.ready()
  finish(question, ok(false))
  expect(run.advance()).toEqual(err('repo/q line 2: Confirmation declined'))
  const unobserved = setup('name: main\nsteps:\n  - repo/child: null\n    async: true\nreturn: done', 'name: child\nprompt: Work')
  const [work] = unobserved.ready()
  finish(work, err('child error'))
  expect(unobserved.advance()).toEqual(err('child error'))
})

it('keeps an unobserved failure separate from a tolerated sibling', () => {
  const run = setup(
    `name: main
steps:
  - repo/job: a
    async: true
  - repo/job: b
    async: true
    id: b
    onError: continue
  - await: $b
  - tool: read
    input: unreachable`,
    'name: job\nsteps: [{tool: read},{tool: read}]',
  )
  const [a, b] = run.ready()
  finish(a, err('required'))
  finish(b, ok(null))
  expect(run.advance()).toEqual(err('required'))
})

it('preserves the actual reported errors of completed siblings', () => {
  const run = setup(
    `name: main
steps:
  - repo/job: a
    id: a
    async: true
  - repo/job: b
    async: true
    id: b
    onError: continue
  - await: $a
    onError: continue
  - await: $b`,
    'name: job\nprompt: Work',
  )
  const [a, b] = run.ready()
  finish(a, err('required'))
  finish(b, err('optional'))
  expect(run.advance()).toEqual(ok({ ok: false, error: 'optional' }))
})

it('lets an explicit await handle a failed iteration even when later items are queued', () => {
  const run = setup(`name: main
steps:
  - each: [a,b,c]
    async: true
    id: jobs
    do: [{tool: read, input: $item}]
  - await: $jobs
    onError: continue`)
  const [a, b] = run.ready()
  finish(a, err('first item failed'))
  finish(b, ok(null))
  expect(run.advance()).toEqual(ok({ ok: false, error: 'first item failed' }))
})

it('refreshes the returned CI result once across its async and awaited aliases', () => {
  const run = setup(
    `name: main
steps:
  - repeat:
      - prompt: Prepare
      - repo/status: $
        async: true
        id: job
      - await: $job
        id: check
      - await: $job
        onError: continue
    until: $job.passed && $check.passed && $.value.passed
    maxIterations: 1`,
    `name: status
steps:
  - waitUntil: $.settled
    interval: 5s
    id: observation
    do: [{tool: read, input: $input}]
return: $observation`,
  )
  const commit = 'commit-1'
  finish(run.only('prompt'), ok(commit))
  const passing = { settled: true, passed: true }
  for (const result of [{ ...passing, passed: false }, passing]) {
    finish(run.only('now'), ok(0))
    const status = run.only('tool')
    expect(status.request.operation).toEqual({ op: 'tool', tool: 'read', input: commit })
    finish(status, ok(result))
    const test = run.only('evaluate')
    expect(test.request.operation).toMatchObject({
      op: 'evaluate',
      bindings: { $job: result, $check: result, $: { ok: true, value: result } },
    })
    finish(test, ok(result.passed))
    if (!result.passed) finish(run.only('limit'), ok(true))
  }
  expect(run.advance()).toEqual(ok({ ok: true, value: passing }))
})

for (const [mode, steps] of [
  ['required', '{repo/status: null, async: true}'],
  ['tolerated', '{repo/status: null, async: true, onError: continue}'],
  ['caught by await', '{repo/status: null, async: true, id: job}\n      - {await: $job, onError: continue}'],
  ['a typed error result', 'repo/forward'],
] as const) {
  it(`respects ${mode} when refreshing a failed observation`, () => {
    const run = setup(
      `name: main
steps:
  - repeat:
      - ${steps}
    until: ${mode === 'required' ? '$.passed' : '$.ok === false'}
    maxIterations: 1`,
      'name: status\noutput: {passed: boolean}\nsteps: [{waitUntil: true, interval: 1s, do: [{tool: read}]}]',
      `name: forward
output: {ok: boolean, "value?": {passed: boolean}, "error?": string}
steps: [{repo/status: null, onError: continue}]`,
    )
    for (const retry of [false, true]) {
      finish(run.only('now'), ok(0))
      finish(run.only('tool'), retry ? err('unavailable') : ok({ passed: false }))
      if (mode !== 'required') {
        const test = run.only('evaluate')
        expect(test.request.operation).toMatchObject({ op: 'evaluate', bindings: { $: { ok: !retry } } })
        finish(test, ok(retry))
      }
      if (!retry) finish(run.only('limit'), ok(true))
    }
    expect(run.advance()).toEqual(mode === 'required' ? err('unavailable') : ok({ ok: false, error: 'unavailable' }))
  })
}

it('refreshes a wait using the original child result after the owner returns', () => {
  const run = setup(
    `name: main
steps:
  - repeat: [{repo/status: null}]
    until: $.passed
    maxIterations: 1`,
    `name: status
steps:
  - repo/seed: null
    async: true
    id: target
  - waitUntil: true
    interval: 5s
    do: [{tool: read, input: $target}]`,
    'name: seed\nprompt: Inspect',
  )
  const before = run.ready()
  for (const v of before) finish(v, v.request.operation.op === 'now' ? ok(0) : ok('sha'))
  for (const passed of [false, true]) {
    const read = run.only('tool')
    expect(read.request.operation).toEqual({ op: 'tool', tool: 'read', input: 'sha' })
    finish(read, ok({ passed }))
    if (!passed) {
      finish(run.only('limit'), ok(true))
      finish(run.only('now'), ok(10))
    }
  }
  expect(run.advance()).toEqual(ok({ passed: true }))
})

for (const flag of [true, false]) {
  it(`counts a failed child as handled only if the await runs (condition ${flag})`, () => {
    const run = setup(
      `name: main
steps:
  - repo/job: flag
    id: flag
    async: true
  - repo/job: work
    id: work
    async: true
  - await: $work
    if: $flag
    onError: continue
    id: handled
  - tool: read
    input: $handled
    if: $flag
  - tool: read
    input: after`,
      'name: job\nprompt: Work',
    )
    const [condition, work] = run.ready()
    const failure = 'missing child result'
    finish(condition, ok(flag))
    finish(work, err(failure))
    if (flag) expect(run.only('tool').request.operation).toEqual({ op: 'tool', tool: 'read', input: { ok: false, error: failure } })
    else expect(run.advance()).toEqual(err(failure))
  })
}

it('applies the implicit join failure to the step that reads the list', () => {
  const run = setup(`name: main
steps:
  - each: [a,b]
    async: true
    id: jobs
    do: [{tool: read}]
  - tool: read
    input: $jobs
    onError: continue`)
  const [a, b] = run.ready()
  finish(a, ok(null))
  finish(b, err('second'))
  expect(run.advance()).toEqual(ok({ ok: false, error: 'second' }))
})

it('registers a launch before computing the next label', () => {
  const run = setup(`name: main
steps:
  - each: [a,b,c]
    async: true
    label: $item.toUpperCase()
    id: jobs
    do: [{prompt: Inspect}]
  - await: $jobs
    onError: continue`)
  finish(run.ready()[0], ok('A'))
  const [work, label] = run.ready()
  expect(label.request.operation.op).toBe('evaluate')
  finish(work, err('missing'))
  expect(run.advance()).toEqual(ok({ ok: false, error: 'missing' }))
})

it('runs only the pending expression before resolving a failed join with a label', () => {
  const run = setup(
    `name: main
steps:
  - repo/job: retry
    id: work
    async: true
  - repo/job: other
    async: true
    id: other
  - await: [$work,$other]
    label: $input?.title
    onError: continue`,
    'name: job\nsteps: [{prompt: Inspect},{prompt: Summarize}]',
  )
  const [a, b] = run.ready()
  finish(a, err('missing'))
  finish(b, ok('work'))
  const ready = run.ready()
  expect(ready.map((v) => v.request.operation.op)).toEqual(['evaluate'])
  finish(ready[0], ok('review'))
  expect(run.advance()).toEqual(ok({ ok: false, error: 'missing' }))
})
