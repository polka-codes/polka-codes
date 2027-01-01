import { describe, expect, it } from 'bun:test'
import { z } from 'zod'
import { linkWorkflows } from '../bundle.js'
import { compileWorkflow } from '../compiler.js'
import type { Value } from '../program.js'
import { err, ok, type Result } from '../result.js'
import { unwrap } from '../unwrap.test.js'
import type { Checkpoint, Invocation, Request, Runtime } from './execution.js'
import { advance, settle, startWorkflow } from './interpreter.js'

function setup(main: string, ...others: string[]): Runtime {
  const definitions = [main, ...others].map((source) => ({ source: 'repo' as const, program: unwrap(compileWorkflow(source)) }))
  const catalog = { tools: new Set(['read', 'write', 'check']) }
  return { bundle: unwrap(linkWorkflows('repo/main', definitions, catalog)), catalog, pollTimeoutMs: 60_000 }
}

function copy<T>(item: T): T {
  return JSON.parse(JSON.stringify(item))
}

// Simulate a new Runner instance for every host interaction, including on child calls.
function drive(runtime: Runtime, input: Value, host: (request: Request) => Result<Value>, child?: Invocation) {
  let state: Checkpoint = startWorkflow(runtime, child ? 'child' : 'run', input, child)
  const ids = new Set<string>()
  for (let i = 0; i < 100; i++) {
    const event = advance(runtime, state)
    if ('success' in event) return event
    state = copy(state)
    const reloaded = advance(runtime, state)
    expect(reloaded).toEqual(copy(event))
    expect(ids.has(event.id)).toBe(false)
    ids.add(event.id)
    expect(settle(state, 'other', ok(false))).toBe(false)
    expect(settle(state, event.id, host(event))).toBe(true)
    expect(settle(state, event.id, ok('duplicate'))).toBe(false)
    state = copy(state)
  }
  throw new Error('Did not finish')
}

describe('resumable workflow execution', () => {
  it('pins resolved parameters, keeps child prompts and state private and resumes exactly once', () => {
    const runtime = setup(
      `name: main
state: { topic: $input.topic }
steps:
  - tool: read
    id: saved
    input: $state.topic
  - repo/review: { source: $saved }
    model: standard
    permissions: [readonly]
    id: review
  - tool: write
    input: { review: $review, topic: $state.topic, source: $saved }
  - pause: Review the saved report
  - sleep: 1m
`,
      `name: review
model: lite
effort: high
tools: [read]
state: { topic: null }
prompt: Review source
input: { source: string }
output: { verdict: string }
steps:
  - ask: Which standard?
  - set: { topic: $ }
  - prompt: Compare with the chosen standard.
    input: $state.topic
    output: { verdict: string }
  - prompt: Check the verdict.
    model: advanced
    tools: []
    input: $
`,
    )
    const calls: Request[] = []
    const result = drive(runtime, { topic: 'limits' }, (request) => {
      calls.push(request)
      const op = request.operation
      if (op.op === 'tool') return ok(op.tool === 'read' ? 'source' : op.input)
      if (op.op === 'ask') return ok('ISO')
      if (op.op === 'prompt') return ok({ verdict: 'pass' })
      return ok(null)
    })
    expect(result).toEqual(ok({ review: { verdict: 'pass' }, topic: 'limits', source: 'source' }))
    expect(calls.map((r) => r.operation.op)).toEqual(['tool', 'ask', 'prompt', 'prompt', 'tool', 'pause', 'sleep'])
    expect(calls[2]).toMatchObject({
      readonly: true,
      operation: { role: 'Review source', input: { source: 'source' }, extra: 'ISO', tools: ['read'], selection: { model: 'standard' } },
    })
    expect(calls[2].frame).toBe(calls[3].frame)
    expect(calls[2].frame).not.toBe(calls[0].frame)
    expect(calls[3].operation).toMatchObject({ tools: [], selection: { model: 'advanced' }, extra: { verdict: 'pass' } })
    expect(calls[4].readonly).toBe(false)
    expect(calls[6].operation).toEqual({ op: 'sleep', ms: 60000 })
  })

  it('consumes structured decisions and stops on success even at the limit', () => {
    const runtime = setup(
      `name: main
steps:
  - repeat:
      - repo/check: $input
        id: decision
      - tool: write
        if: $decision.repair
        input: $decision.task
    until: $decision.done
    maxIterations: 2
`,
      `name: check
prompt: Evaluate
output: { done: boolean, repair: boolean, task: string }
`,
    )
    let checks = 0
    const writes: Value[] = []
    const result = drive(runtime, 'QA', ({ operation: op }) => {
      if (op.op === 'prompt') return ok({ done: ++checks === 2, repair: checks === 1, task: 'Fix it' })
      if (op.op === 'tool') {
        writes.push(op.input)
        return ok(null)
      }
      throw new Error(op.op)
    })
    expect(result).toEqual(ok({ done: true, repair: false, task: 'Fix it' }))
    expect(writes).toEqual(['Fix it'])
    expect(drive(runtime, 'QA', () => ok({ done: 'unknown' }))).toMatchObject({
      success: false,
      error: expect.stringContaining('Invalid prompt result'),
    })
  })

  it('polls a fixed target and refreshes the successful observation on bounded retry without repeating the write', () => {
    const runtime = setup(
      `name: main
steps:
  - while: $.failed
    maxIterations: 1
    do:
      - tool: write
      - repo/ci: $.head
`,
      `name: ci
steps:
  - waitUntil: $.settled
    interval: 5s
    timeout: 15s
    do:
      - tool: check
        input: $
`,
    )
    let time = 100
    const observations: Value[] = []
    const events: string[] = []
    const result = drive(runtime, { failed: true }, ({ operation: op, polling, readonly }) => {
      events.push(op.op === 'tool' ? op.tool : op.op)
      switch (op.op) {
        case 'now':
          return ok(time)
        case 'sleep':
          time += op.ms
          return ok(null)
        case 'limit':
          expect(op).toMatchObject({ reason: 'iterations', attempts: 1, last: { settled: true, failed: true } })
          return ok(true)
        case 'tool':
          if (op.tool === 'write') return ok({ head: 'c5' })
          expect(polling && readonly).toBe(true)
          observations.push(op.input)
          return ok({ settled: observations.length > 1, failed: observations.length < 3 })
        default:
          throw new Error(op.op)
      }
    })
    expect(result).toEqual(ok({ settled: true, failed: false }))
    expect(observations).toEqual(['c5', 'c5', 'c5'])
    expect(events.filter((v) => v !== 'now')).toEqual(['write', 'check', 'sleep', 'check', 'limit', 'check'])
  })

  it('waits only to the deadline, then offers a fresh window upon Retry', () => {
    const runtime = setup(`name: main
steps:
  - waitUntil: $.ready
    interval: 5m
    do: [{ tool: check }]
`)
    let time = 0,
      retried = false
    const result = drive(runtime, null, ({ operation: op }) => {
      switch (op.op) {
        case 'now':
          return ok(time)
        case 'tool':
          return ok({ ready: retried })
        case 'sleep':
          time += op.ms
          return ok(null)
        case 'limit':
          expect(op.reason).toBe('timeout')
          retried = true
          return ok(true)
        default:
          throw new Error(op.op)
      }
    })
    expect(result).toEqual(ok({ ready: true }))
    expect(time).toBe(60000)
  })

  it('inherits global hooks, chains transformed inputs and uses distinct occurrences in a loop', () => {
    const runtime = setup(
      `name: main
hooks:
  review:
    - tool: read
      input: { count: $hook.count, draft: $input }
steps:
  - each: $input
    do: [{ repo/child: $item }]
`,
      `name: child
hooks:
  review:
    - tool: check
      input: $input
steps:
  - hook: review
    input: $input
`,
    )
    let count = 0
    const result = drive(runtime, ['first', 'second'], ({ operation: op }) => {
      if (op.op === 'hook') return ok(++count)
      if (op.op === 'tool') return ok(op.tool === 'read' ? op.input : { checked: op.input })
      throw new Error(op.op)
    })
    expect(result).toEqual(ok([{ checked: { count: 1, draft: 'first' } }, { checked: { count: 2, draft: 'second' } }]))
  })

  it('launches independent iterations before joining, preserves order, and never interprets data as a handle', () => {
    const runtime = setup(`name: main
state: { file: null }
steps:
  - context: [{ file: AGENTS.md }]
    id: common
  - each: $input
    async: true
    onError: continue
    label: $item
    id: results
    do:
      - set: { file: $item }
      - tool: read
        input: { path: $state.file, context: $common, index: $index }
  - tool: check
    input: $state.file
    id: other
return: { results: $results, other: $other }
`)
    const events: string[] = []
    const children = new Map<string, Invocation>()
    const result = drive(runtime, ['a', 'bad', 'c'], (request) => {
      const op = request.operation
      events.push(op.op)
      switch (op.op) {
        case 'context':
          return ok('common')
        case 'launch':
          children.set(request.id, op.invocation)
          return ok(request.id)
        case 'tool':
          expect(op.input).toBeNull()
          return ok({ handles: ['not-a-handle'] })
        case 'join': {
          const child = children.get(op.handle)
          if (!child) throw new Error('Unknown child')
          return drive(
            runtime,
            null,
            ({ operation: read }) => {
              if (read.op !== 'tool') throw new Error(read.op)
              return op.handle === [...children.keys()][1] ? err('unavailable') : ok(read.input)
            },
            child,
          )
        }
        default:
          throw new Error(op.op)
      }
    })
    expect(events).toEqual(['context', 'launch', 'launch', 'launch', 'tool', 'join', 'join', 'join'])
    expect(result).toEqual(
      ok<Value>({
        results: [
          { ok: true, value: { path: 'a', context: 'common', index: 0 } },
          { ok: false, error: 'unavailable' },
          { ok: true, value: { path: 'c', context: 'common', index: 2 } },
        ],
        other: { handles: ['not-a-handle'] },
      }),
    )
  })

  it('joins referenced children once, then propagates unobserved failures', () => {
    const runtime = setup(
      `name: main
steps:
  - repo/work: one
    async: true
    id: first
  - repo/work: two
    async: true
    id: second
  - await: [$second, $first]
  - tool: read
    input: [$first, $]
  - repo/work: unobserved
    async: true
  - tool: read
`,
      'name: work\nprompt: Inspect',
    )
    const joins: string[] = []
    const launched = new Map<string, string>()
    const reads: Value[] = []
    const result = drive(runtime, null, ({ id, operation: op }) => {
      if (op.op === 'launch') {
        launched.set(id, String(op.invocation.input))
        return ok(null)
      }
      if (op.op === 'join') {
        const input = launched.get(op.handle)
        if (!input) throw new Error('Unknown launch')
        joins.push(input)
        return input === 'unobserved' ? err('child failed') : ok(input)
      }
      if (op.op === 'tool') {
        reads.push(op.input)
        return ok(null)
      }
      throw new Error(op.op)
    })
    expect(joins).toEqual(['two', 'one', 'unobserved'])
    expect(reads[0]).toEqual(['one', ['two', 'one']])
    expect(result).toEqual(err('child failed'))
  })

  it('bounds omitted repeat and while limits, checking for success before offering one more attempt', () => {
    for (const [body, target] of [
      ['repeat: [{tool: read}]\n    until: $.done', 20],
      ['while: $.again\n    do: [{tool: read}]', 22],
    ] as const) {
      const runtime = setup(`name: main\nsteps:\n  - ${body}`)
      let reads = 0
      const attempts: number[] = []
      const progress: (number | undefined)[] = []
      const result = drive(runtime, { again: true }, ({ operation, progress: active }) => {
        if (operation.op === 'limit') {
          attempts.push(operation.attempts)
          return ok(true)
        }
        if (operation.op !== 'tool') throw new Error(operation.op)
        progress.push(active[0].total)
        reads++
        return ok({ again: reads < target, done: reads === target })
      })
      expect(result).toEqual(ok({ again: false, done: true }))
      expect(reads).toBe(target)
      expect(attempts).toEqual(target === 20 ? [] : [20, 21])
      expect(progress[0]).toBe(20)
      expect(progress.at(-1)).toBe(target)
    }
  })

  it('allows one more attempt after the maximum authored allowance', () => {
    const runtime = setup('name: main\nsteps:\n  - repeat: [{tool: read}]\n    until: $.done\n    maxIterations: 100')
    const state = startWorkflow(runtime, 'test', null)
    for (let i = 1; i <= 101; i++) {
      const read = advance(runtime, state)
      if ('success' in read || read.operation.op !== 'tool') throw new Error('Expected a read')
      expect(settle(state, read.id, ok({ done: i === 101 }))).toBe(true)
      if (i === 100) {
        const limit = advance(runtime, state)
        expect(limit).toMatchObject({ operation: { op: 'limit', attempts: 100 } })
        if ('success' in limit) throw new Error('Expected the iteration limit')
        settle(state, limit.id, ok(true))
      }
    }
    expect(advance(runtime, state)).toEqual(ok({ done: true }))
  })

  it('yields for cancellation even in an entirely local loop', () => {
    // Allow enough local work to reach the cancellation check before the loop limit.
    const runtime = setup(
      'name: main\nstate: { again: true }\nsteps:\n  - while: $state.again\n    maxIterations: 100\n    do: [{ set: { again: true } }]',
    )
    const state = startWorkflow(runtime, 'cancel', null)
    const next = advance(runtime, state)
    expect(next).toMatchObject({ operation: { op: 'check' } })
    if ('success' in next) throw new Error('Expected a checkpoint')
    settle(state, next.id, err('cancelled'))
    expect(advance(runtime, state)).toEqual(err('cancelled'))
  })

  it('records a failed dispatch in its position and continues with the next async item', () => {
    const runtime = setup(
      `name: main
steps:
  - each: [a, b, c]
    async: true
    onError: continue
    do: [repo/test]
`,
      'name: test\nprompt: Test',
    )
    const launches: number[] = []
    const result = drive(runtime, null, ({ operation: op, progress }) => {
      if (op.op === 'join') return ok('done')
      if (op.op !== 'launch') throw new Error(op.op)
      const attempt = progress[0].attempt
      launches.push(attempt)
      return attempt === 2 ? err('launch failed') : ok(`handle-${attempt}`)
    })
    expect(launches).toEqual([1, 2, 3])
    expect(result).toEqual(
      ok<Value>([
        { ok: true, value: 'done' },
        { ok: false, error: 'launch failed' },
        { ok: true, value: 'done' },
      ]),
    )
  })

  it('keeps refreshed CI evidence after Retry and stops without rereading when Retry is declined', () => {
    const runtime = setup(`name: main
steps:
  - waitUntil: true
    interval: 5s
    id: ci
    do: [{ tool: check }]
  - while: $ci.failed
    do: [{ tool: read }]
    maxIterations: 1
return: { status: $ci, preparation: $ }
`)
    for (const retry of [true, false]) {
      const visits: string[] = []
      const result = drive(runtime, null, ({ operation }) => {
        if (operation.op === 'now') return ok(0)
        if (operation.op === 'limit') return ok(retry)
        if (operation.op !== 'tool') throw new Error(operation.op)
        visits.push(operation.tool)
        return operation.tool === 'check' ? ok({ failed: visits.length === 1 }) : ok('prepared')
      })
      expect(visits).toEqual(retry ? ['check', 'read', 'check'] : ['check', 'read'])
      expect(result).toEqual(retry ? ok({ status: { failed: false }, preparation: 'prepared' }) : err('Retry declined'))
    }
  })

  it('refreshes a child poll against the original hook owner state', () => {
    const runtime = setup(
      `name: main
state: {pr: 17}
hooks: {inspect: [{tool: check, input: $state.pr}]}
steps:
  - repo/poll: null
    id: ci
  - set: {pr: 18}
  - repeat: [{sleep: 1s}]
    until: $ci.passed
    maxIterations: 1
return: $ci`,
      'name: poll\nsteps: [{waitUntil: true, interval: 1s, do: [{hook: inspect}]}]',
    )
    const reads: Value[] = []
    const result = drive(runtime, null, ({ operation }) => {
      if (operation.op === 'now' || operation.op === 'sleep') return ok(0)
      if (operation.op === 'limit') return ok(true)
      if (operation.op === 'hook') return ok(1)
      if (operation.op !== 'tool') throw new Error(operation.op)
      reads.push(operation.input)
      return ok({ passed: reads.length === 2 })
    })
    expect(reads).toEqual([17, 17])
    expect(result).toEqual(ok({ passed: true }))
  })

  it.each([
    ['named', 'sleep: 1s', '$tolerated'],
    ['repeated await', 'await: $ci, onError: continue', '$'],
  ])('retries through a tolerant alias after a failed refresh (%s)', (_, body, alias) => {
    const runtime = setup(`name: main
steps:
  - waitUntil: true
    interval: 1s
    id: ci
    do: [{tool: check}]
  - await: $ci
    id: tolerated
    onError: continue
  - await: $ci
  - repeat: [{${body}}]
    until: "${alias}.ok && ${alias}.value.passed"
    maxIterations: 1
return: $tolerated`)
    const passed = { ok: true, value: { passed: true } }
    const observed: Value[] = []
    let checks = 0
    const result = drive(runtime, null, ({ operation }) => {
      if (operation.op === 'now' || operation.op === 'sleep') return ok(0)
      if (operation.op === 'limit') {
        observed.push(operation.observations[alias])
        return ok(observed.length <= 2)
      }
      if (operation.op === 'evaluate') return ok(Bun.deepEquals(operation.bindings[alias], passed))
      if (operation.op !== 'tool') throw new Error(operation.op)
      return ++checks === 2 ? err('offline') : ok({ passed: checks === 3 })
    })
    expect(observed).toEqual([
      { ok: true, value: { passed: false } },
      { ok: false, error: 'offline' },
    ])
    expect(checks).toBe(3)
    expect(result).toEqual(ok(passed))
  })

  it('lets a second loop retry a check after the first loop handled its failure', () => {
    const runtime = setup(`name: main
steps:
  - waitUntil: true
    interval: 1s
    do: [{tool: check}]
    id: ci
  - await: $ci
    onError: continue
    id: tolerated
  - await: $ci
  - repeat: [{sleep: 1s}]
    until: $tolerated.ok === false
    onError: continue
    maxIterations: 1
  - repeat: [{sleep: 1s}]
    until: $.ok
    maxIterations: 1`)
    let checks = 0
    let retries = 0
    const result = drive(runtime, null, ({ operation }) => {
      if (operation.op === 'now' || operation.op === 'sleep') return ok(0)
      if (operation.op === 'limit') return ok(++retries <= 2)
      if (operation.op === 'evaluate') return ok(Bun.deepEquals(operation.bindings.$tolerated, { ok: false, error: 'offline' }))
      if (operation.op !== 'tool') throw new Error(operation.op)
      return ++checks === 2 ? err('offline') : ok(checks)
    })
    expect(result).toEqual(ok({ ok: true, value: 3 }))
    expect(checks).toBe(3)
  })

  it('refreshes all names for the last check without refreshing unrelated observations', () => {
    const runtime = setup(`name: main
steps:
  - waitUntil: true
    interval: 5s
    id: build
    do: [{ tool: check, input: build }]
  - waitUntil: true
    interval: 5s
    id: ci
    do: [{ tool: check, input: tests }]
  - await: $ci
    id: reviewed
    onError: continue
  - while: $.value.failed
    maxIterations: 1
    do: [{ sleep: 1s }]
return: { build: $build, tests: $ci, reviewed: $reviewed, last: $ }`)
    const reads: Value[] = []
    const result = drive(runtime, null, ({ operation }) => {
      if (operation.op === 'now' || operation.op === 'sleep') return ok(0)
      if (operation.op === 'limit') return ok(true)
      if (operation.op !== 'tool') throw new Error(operation.op)
      reads.push(operation.input)
      return ok({ failed: reads.length < 3 })
    })
    const passed = { failed: false }
    const reviewed = { ok: true, value: passed }
    expect(reads).toEqual(['build', 'tests', 'tests'])
    expect(result).toEqual(ok({ build: { failed: true }, tests: passed, reviewed, last: reviewed }))
  })

  it.each([
    ['await', 'repeat: [{ await: $ci, onError: continue }]\n    until: $.ok === false'],
    ['loop', 'repeat: [{ sleep: 1s }]\n    until: $ci.passed\n    onError: continue'],
  ])('reports a failed refresh when an earlier alias is read after a tolerant %s', (_, loop) => {
    const runtime = setup(`name: main
steps:
  - waitUntil: true
    interval: 5s
    id: ci
    do: [{ tool: check }]
  - ${loop}
    maxIterations: 1
  - await: $ci
    onError: continue`)
    let checks = 0
    const result = drive(runtime, null, ({ operation }) => {
      if (operation.op === 'now' || operation.op === 'sleep') return ok(0)
      if (operation.op === 'limit') return ok(true)
      if (operation.op === 'evaluate') return ok(Bun.deepEquals(operation.bindings.$, { ok: false, error: 'offline' }))
      if (operation.op !== 'tool') throw new Error(operation.op)
      return ++checks === 1 ? ok({ passed: false }) : err('offline')
    })
    expect(result).toEqual(ok({ ok: false, error: 'offline' }))
    expect(checks).toBe(2)
  })

  it('keeps a refreshed observation from overwriting a shadowed result', () => {
    const runtime = setup(`name: main
steps:
  - tool: read
    id: ci
  - repeat:
      - waitUntil: true
        interval: 5s
        id: ci
        do: [{ tool: check }]
    until: $ci.passed
    maxIterations: 1
return: { outer: $ci, inner: $ }
`)
    let checks = 0
    const result = drive(runtime, null, ({ operation }) => {
      if (operation.op === 'now') return ok(0)
      if (operation.op === 'limit') return ok(true)
      if (operation.op !== 'tool') throw new Error(operation.op)
      return operation.tool === 'check' ? ok({ passed: ++checks === 2 }) : ok('outside the loop')
    })
    expect(result).toEqual(ok({ outer: 'outside the loop', inner: { passed: true } }))
    expect(checks).toBe(2)
  })

  it('refreshes the original check before a nested loop shadows its name with its own result', () => {
    const runtime = setup(`name: main
steps:
  - waitUntil: true
    interval: 5s
    id: ci
    do: [{ tool: check }]
  - each: [test]
    do:
      - while: $ci.failed
        id: ci
        maxIterations: 1
        do: [{ tool: read }]
      - await: $ci
return: { outer: $ci, inner: $ }`)
    let checks = 0
    const result = drive(runtime, null, ({ operation }) => {
      if (operation.op === 'now') return ok(0)
      if (operation.op === 'limit') return ok(true)
      if (operation.op !== 'tool') throw new Error(operation.op)
      return operation.tool === 'check' ? ok({ failed: ++checks === 1 }) : ok('loop result')
    })
    expect(result).toEqual(ok({ outer: { failed: false }, inner: ['loop result'] }))
  })

  it('refreshes a completed wait again after handling a transient refresh failure', () => {
    const runtime = setup(
      `name: main
steps:
  - repo/status: null
    id: ci
    onError: continue
  - repeat: [{tool: read}]
    until: $ci.ok && $ci.value.passed
    maxIterations: 1
return: $ci`,
      'name: status\nsteps: [{waitUntil: true, interval: 1s, do: [{tool: check}]}]',
    )
    const visits: string[] = []
    const passing = { ok: true, value: { passed: true } }
    let retries = 0
    let checks = 0
    const result = drive(runtime, null, ({ operation: op }) => {
      if (op.op === 'now') return ok(0)
      if (op.op === 'evaluate') return ok(Bun.deepEquals(op.bindings.$ci, passing))
      if (op.op === 'limit') return ok(++retries <= 2)
      if (op.op !== 'tool') throw new Error(op.op)
      visits.push(op.tool)
      if (op.tool === 'read') return ok(null)
      checks++
      return checks === 2 ? err('CI temporarily unavailable') : ok({ passed: checks === 3 })
    })
    expect(result).toEqual(ok(passing))
    expect(visits).toEqual(['check', 'read', 'check', 'read', 'check'])
  })

  it('does not recover failed approval expressions in an enclosing call', () => {
    const runtime = setup(
      'name: main\nsteps:\n  - repo/review: $input\n    onError: continue\n  - tool: write',
      'name: review\nsteps:\n  - approve: $input.draft.trim()',
    )
    const result = drive(runtime, {}, ({ operation }) => {
      expect(operation.op).toBe('evaluate')
      return err('Missing draft')
    })
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('Missing draft') })
  })

  it('preserves continued loop outcomes and consumes a handled child error only once', () => {
    const runtime = setup(
      `name: main
steps:
  - while: false
    do: [{tool: write}]
    onError: continue
    id: empty
  - repeat: [{tool: read}]
    until: true
    onError: continue
    id: success
  - waitUntil: true
    interval: 1s
    do: [{tool: check}]
    onError: continue
    id: failure
  - repo/test: null
    async: true
  - await: $
    onError: continue
return: [$empty, $success, $failure, $]
`,
      'name: test\nprompt: Test',
    )
    const result = drive(runtime, 'start', ({ operation: op }) => {
      if (op.op === 'launch') return ok('child')
      if (op.op === 'join') return err('broken')
      if (op.op === 'now') return ok(0)
      if (op.op === 'tool') return op.tool === 'read' ? ok('a') : err('no access')
      throw new Error(op.op)
    })
    expect(result).toEqual(
      ok<Value>([
        { ok: true, value: 'start' },
        { ok: true, value: 'a' },
        { ok: false, error: 'no access' },
        { ok: false, error: 'broken' },
      ]),
    )
  })

  it('carries progress into nested calls and snapshots the hook owner’s initialized state', () => {
    const runtime = setup(
      `name: main
state: { owner: $input.name }
hooks:
  review:
    - tool: check
      input: $state.owner
steps:
  - each: [first, second]
    label: $item
    do:
      - repo/test: $item
        label: Reviewing
`,
      'name: test\nsteps: [{hook: review}]',
    )
    const progress: string[] = []
    const result = drive(runtime, { name: 'alice' }, (request) => {
      if (request.operation.op === 'hook') {
        progress.push(`${request.label} ${request.progress.at(0)?.label}`)
        return ok(1)
      }
      if (request.operation.op !== 'tool') throw new Error(request.operation.op)
      return ok(request.operation.input)
    })
    expect(result).toEqual(ok(['alice', 'alice']))
    expect(progress).toEqual(['Reviewing first', 'Reviewing second'])
  })

  it('passes normalized named outputs from explicit steps and prompt-only child workflows', () => {
    const catalog = {
      contracts: new Map<string, z.ZodType>([
        ['Report', z.object({ summary: z.string().trim() })],
        ['Count', z.string().transform(Number)],
      ]),
    }
    const definitions = [
      'name: main\nsteps: [{ prompt: Test, output: Report, id: report }, repo/count]\nreturn: { report: $report, count: $ }',
      'name: count\nprompt: Count\noutput: Count',
    ].map((source) => ({ source: 'repo' as const, program: unwrap(compileWorkflow(source)) }))
    const bundle = unwrap(linkWorkflows('repo/main', definitions, catalog))
    const result = drive({ bundle, catalog, pollTimeoutMs: 1 }, null, ({ operation: op }) => {
      if (op.op === 'prompt' && op.output === 'Report') return ok({ summary: '  pass ', extra: true })
      expect(op).toMatchObject({ op: 'prompt', output: 'Count' })
      return ok('17')
    })
    expect(result).toEqual(ok({ report: { summary: 'pass' }, count: 17 }))
  })

  it('keeps launches unique when a display label fails', () => {
    const runtime = setup(`name: main
steps:
  - each: [a, b]
    label: $item.toUpperCase()
    async: true
    onError: continue
    do: [{tool: read}]
`)
    const labels: (string | undefined)[] = []
    const result = drive(runtime, null, ({ operation: op, progress }) => {
      if (op.op === 'evaluate') return op.bindings.$item === 'a' ? ok('A') : err('unavailable')
      if (op.op === 'launch') labels.push(progress[0].label)
      return ok(null)
    })
    expect(result.success).toBe(true)
    expect(labels).toEqual(['A', undefined])
  })

  it('rechecks a named observation through an error envelope and an intervening step', () => {
    const runtime = setup(`name: main
steps:
  - repeat:
      - tool: write
      - waitUntil: true
        interval: 10s
        id: status
        onError: continue
        do: [{ tool: check }]
      - tool: read
    until: $status.value.passed
    maxIterations: 1
`)
    const operations: string[] = []
    const result = drive(runtime, null, ({ operation: op }) => {
      if (op.op === 'now') return ok(0)
      if (op.op === 'limit') return ok(true)
      if (op.op !== 'tool') throw new Error(op.op)
      operations.push(op.tool)
      return op.tool === 'check' ? ok({ passed: operations.length > 2 }) : ok(op.tool)
    })
    expect(result).toEqual(ok('read'))
    expect(operations).toEqual(['write', 'check', 'read', 'check'])
  })

  it('stops before refreshing another target when a required observation fails', () => {
    const runtime = setup(
      `name: main
steps:
  - repeat:
      - repo/status: build
        id: build
      - repo/status: tests
        id: tests
    until: $build.passed && $tests.passed
    maxIterations: 1`,
      'name: status\nsteps: [{waitUntil: true, interval: 1s, do: [{tool: check, input: $input}]}]',
    )
    const targets: Value[] = []
    const result = drive(runtime, null, ({ operation: op }) => {
      if (op.op === 'now') return ok(0)
      if (op.op === 'limit') return ok(true)
      if (op.op === 'evaluate') return ok(false)
      if (op.op !== 'tool') throw new Error(op.op)
      targets.push(op.input)
      return targets.length > 2 ? err('unavailable') : ok({ passed: false })
    })
    expect(result).toEqual(err('unavailable'))
    expect(targets).toEqual(['build', 'tests', 'build'])
  })

  it('validates a refreshed verdict before the caller can accept missing evidence', () => {
    const runtime = setup(
      `name: main
steps:
  - repeat: [{repo/status: null, onError: continue}]
    until: $.value.passed
    maxIterations: 1`,
      `name: status
output: {passed: boolean, evidence: string}
steps:
  - waitUntil: true
    interval: 1s
    do: [{tool: check}]`,
    )
    let reads = 0
    const result = drive(runtime, null, ({ operation: op }) => {
      if (op.op === 'now') return ok(0)
      if (op.op === 'limit') return ok(true)
      if (op.op !== 'tool') throw new Error(op.op)
      return ++reads === 1 ? ok({ passed: false, evidence: 'CI failed' }) : ok({ passed: true })
    })
    expect(reads).toBe(2)
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('Invalid output for repo/status') })
  })

  it('refreshes each distinct CI target in a compound predicate and preserves call envelopes', () => {
    const runtime = setup(
      `name: main
steps:
  - repeat:
      - tool: write
      - repo/status: build
        id: build
        onError: continue
      - repo/status: test
        id: test
        onError: continue
    until: $build.value.passed && $test.value.passed && $.value.passed
    maxIterations: 1
`,
      `name: status
steps:
  - waitUntil: true
    interval: 5s
    do: [{tool: check, input: $input}]
`,
    )
    const visits: Value[] = []
    const result = drive(runtime, null, ({ operation: op }) => {
      if (op.op === 'now') return ok(0)
      if (op.op === 'limit') return ok(true)
      if (op.op === 'evaluate')
        return ok(Object.values(op.bindings).every((result) => Bun.deepEquals(result, { ok: true, value: { passed: true } })))
      if (op.op !== 'tool') throw new Error(op.op)
      visits.push(op.tool === 'write' ? 'write' : op.input)
      return ok({ passed: op.input === 'build' || visits.length > 3 })
    })
    expect(result).toEqual(ok({ ok: true, value: { passed: true } }))
    expect(visits.filter((v) => v === 'write')).toHaveLength(1)
    expect(visits.filter((v) => v === 'build')).toHaveLength(2)
    expect(visits.filter((v) => v === 'test')).toHaveLength(2)
  })
})
