import { z } from 'zod'
import { type EachSource, type Instruction, isModelSource, type LoopInstruction, type Value } from '../program.js'
import type { Result } from '../result.js'
import {
  continued,
  currentScope,
  type EachItems,
  type Effects,
  type Frame,
  hookOwners,
  type Invocation,
  type Loop,
  type Observation,
  OperationFailure,
  perform,
  type Runtime,
  type Scope,
  type Slot,
  type StepContext,
} from './execution.js'
import { activeSelection, launch, milliseconds, validateOutput } from './operations.js'
import { condition, label, namedScope, observationOf, readSlot, resolve, visibleNames } from './values.js'

export function iterationLimit(runtime: Runtime, step: Instruction) {
  if (step.op === 'repeat' || step.op === 'while') return step.maxIterations ?? (runtime.iterationBudget === 'host' ? undefined : 20)
}

export function finish(frame: Frame, id: string | undefined, result: Slot, next = frame.pc + 1) {
  const scope = currentScope(frame)
  scope.last = result
  if (id) scope.names[`$${id}`] = result
  frame.pc = next
}

function capture(context: StepContext, start: number, end: number): Invocation {
  const { frame, readonly, polling } = context
  const { name, hook, input, policies } = frame
  // Captures contain data and handles only. Retaining earlier retry recipes here
  // would chain the entire history of a polling loop into every new checkpoint.
  const data = (slot: Slot): Slot => {
    if ('handles' in slot) return slot
    return 'value' in slot ? { value: slot.value } : { error: slot.error }
  }
  const names = Object.fromEntries(Object.entries(visibleNames(frame)).map(([name, slot]) => [name, data(slot)]))
  return {
    name,
    hook,
    input,
    policies,
    selection: activeSelection(frame),
    owners: hookOwners(context),
    readonly,
    polling,
    context: frame.context,
    block: { start, end, state: frame.state, scope: { last: data(currentScope(frame).last), names } },
  }
}

function* finishLoop(frame: Frame, step: LoopInstruction, last: Slot): Effects<void> {
  let result = last
  if (step.onError === 'continue') {
    // Replaying a wait already reapplies its own envelope.
    if (step.op === 'waitUntil' && 'value' in last) result = { ...last, value: { ok: true, value: last.value } }
    else result = continued('handles' in last ? { value: yield* readSlot(last), observation: observationOf(frame, last) } : last)
  }
  if (frame.pc === step.end - 1) frame.loops.pop()
  finish(frame, step.id, result, step.end)
}

function* now(): Effects<number> {
  const { value } = yield* perform({ op: 'now' })
  if (typeof value !== 'number') throw new Error('Invalid host clock')
  return value
}

function* startItem(context: StepContext, step: LoopInstruction, loop: Loop, items: Value[]): Effects<void> {
  const { frame, program } = context
  loop.scope.names = { $item: { value: loop.tier ? loop.index : items[loop.index] }, $index: { value: loop.index } }
  if (step.label) {
    const child = { ...frame, loops: [...frame.loops, loop] }
    loop.label = yield* label(program, child, step.label)
  }
}

const modelRefs = z.array(z.string().regex(/\S/)).min(1)

function* eachItems({ program, frame }: StepContext, source: EachSource): Effects<EachItems> {
  if (!isModelSource(source)) {
    const items = yield* resolve(program, frame, source)
    if (!Array.isArray(items)) throw new Error('Expected a list for each')
    return { items }
  }
  const { models: tier, limit } = source
  const { value } = yield* perform({ op: 'selectModels', tier, limit })
  const refs = modelRefs.safeParse(value)
  if (!refs.success || refs.data.length > limit || new Set(refs.data).size !== refs.data.length)
    throw new Error(`Expected 1 to ${limit} distinct model references for tier "${tier}".`)
  return { tier, items: refs.data }
}

export function* enterLoop(context: StepContext, step: LoopInstruction): Effects<void> {
  const { frame, program, runtime } = context
  const last = currentScope(frame).last
  let loop: Loop = { start: frame.pc, scope: { last, names: {} }, index: 0, label: frame.label }
  if (step.op === 'each') {
    const source = yield* eachItems(context, step.each)
    if (source.items.length === 0) return finish(frame, step.id, { value: [] }, step.end)
    loop = { ...loop, ...source }
    if (step.async) loop.handles = []
    else loop.results = []
    yield* startItem(context, step, loop, source.items)
  } else if (step.op === 'while' && !(yield* condition(program, frame, step.while))) {
    return yield* finishLoop(frame, step, last)
  } else if (step.op === 'waitUntil') {
    loop.deadline = (yield* now()) + (step.timeout ? milliseconds(step.timeout) : runtime.pollTimeoutMs)
    loop.observation = {
      id: [frame.id, frame.pc, ...frame.loops.map((outer) => outer.index)].join(':'),
      wrappers: [],
      invocation: capture(context, frame.pc, step.end),
    }
  }
  frame.loops.push(loop)
  frame.pc = loop.handles ? step.end - 1 : frame.pc + 1
}

function* nextItem(context: StepContext, step: LoopInstruction, loop: Loop, items: Value[], parent: Frame): Effects<void> {
  const { frame } = context
  const next: Loop = { ...loop, index: loop.index + 1, scope: { last: currentScope(parent).last, names: {} }, failure: undefined }
  const tolerate = step.onError === 'continue'
  if (loop.handles) {
    const invocation = capture(context, loop.start + 1, step.end - 1)
    const handle = yield* launch(invocation, tolerate)
    // The next label may suspend before the new iteration is installed.
    // Replaying this instruction writes the same handle to the same position.
    loop.handles[loop.index] = handle
  } else {
    const value = loop.failure === undefined ? yield* readSlot(loop.scope.last) : null
    const item = !tolerate ? value : loop.failure === undefined ? { ok: true, value } : { ok: false, error: loop.failure }
    next.results = [...(loop.results ?? []), item]
  }
  if (next.index === items.length) {
    frame.loops.pop()
    const slot = next.handles ? { handles: next.handles, list: true, tolerate } : { value: next.results ?? [] }
    return finish(frame, step.id, slot, step.end)
  }
  yield* startItem({ ...context, frame: parent }, step, next, items)
  frame.loops[frame.loops.length - 1] = next
  frame.pc = loop.handles ? step.end - 1 : loop.start + 1
}

// A fixed command, script or poll cannot consume a new instruction. Only
// agents reached in the retried body can act on a correction.
function canGuide({ runtime }: StepContext, body: Instruction[], start: number, end: number) {
  const seen = new Set<string>()
  function hasAgent(steps: Instruction[], from = 0, to = steps.length): boolean {
    for (let i = from; i < to; i++) {
      const step = steps[i]
      if (step.op === 'next') continue
      if (
        step.if === false ||
        step.op === 'waitUntil' ||
        (step.op === 'while' && step.while === false) ||
        (step.op === 'each' && Array.isArray(step.each) && !step.each.length)
      ) {
        if ('end' in step) i = step.end - 1
        continue
      }
      if (step.op === 'prompt') return true
      if (step.op === 'call' && !seen.has(step.call)) {
        seen.add(step.call)
        const program = runtime.bundle.programs[step.call] ?? runtime.bundle.specialists?.[step.call]
        if (program && hasAgent(program.steps)) return true
      }
    }
    return false
  }
  return hasAgent(body, start, end)
}

function applyWrappers(context: StepContext, result: Result<Slot>, observation: Observation): Slot {
  let refreshed: Slot
  if (result.success) {
    if (!('value' in result.data)) throw new Error('Expected a completed wait')
    refreshed = { value: result.data.value }
  } else refreshed = { error: result.error }
  for (const wrapper of observation.wrappers) {
    // A failed read has no value to validate until the first handler catches it.
    if (wrapper === 'continue') refreshed = continued(refreshed)
    else if ('value' in refreshed) refreshed = validateOutput(context, refreshed, wrapper.workflow)
  }
  // The original wait and wrappers still apply after a handled refresh failure.
  return { ...refreshed, observation }
}

// Predicate operands choose the targets and their order. Include every visible
// alias of those targets, even if the predicate used only the last result.
function* refreshObservations(
  context: StepContext,
  testScope: Scope,
  observations: Record<string, Value>,
  updates: Map<string, Scope>,
): Effects<boolean> {
  const groups = new Map<string, { name: string; source: Observation }[]>()
  for (const name of new Set([...Object.keys(observations), '$', ...Object.keys(testScope.names)])) {
    const source = observationOf(context.frame, name === '$' ? testScope.last : testScope.names[name])
    if (!source) continue
    const group = groups.get(source.id)
    if (group) group.push({ name, source })
    else if (Object.hasOwn(observations, name)) groups.set(source.id, [{ name, source }])
  }
  for (const group of groups.values()) {
    const result = yield { op: 'call', invocation: group[0].source.invocation }
    let failure: string | undefined
    for (const { name, source } of group) {
      const slot = applyWrappers(context, result, source)
      // An await can handle a failed refresh. Its unwrapped aliases must
      // report that failure only when read, never the old successful value.
      if ('error' in slot && Object.hasOwn(observations, name)) failure = slot.error
      if (name === '$') testScope.last = slot
      else {
        testScope.names[name] = slot
        updates.set(name, namedScope(context.frame, name))
      }
    }
    if (failure !== undefined) throw new OperationFailure(failure)
  }
  return groups.size > 0
}

export function* nextIteration(context: StepContext, step: LoopInstruction, code: Instruction[]): Effects<void> {
  const { frame, program, runtime } = context
  const loop = frame.loops.at(-1)
  if (!loop) throw new Error('Missing loop')
  const parent = { ...frame, loops: frame.loops.slice(0, -1) }
  if (loop.items) return yield* nextItem(context, step, loop, loop.items, parent)

  const last = loop.scope.last
  const attempts = loop.index + 1
  const next: Loop = { ...loop, index: attempts, scope: { last, names: {} }, retryInstruction: undefined }
  const observations: Record<string, Value> = {}
  if (step.op === 'waitUntil') {
    const value = yield* readSlot(last)
    if (yield* condition(program, frame, step.waitUntil, observations)) {
      return yield* finishLoop(frame, step, { value, observation: loop.observation })
    }
    const time = yield* now()
    if (loop.deadline === undefined) throw new Error('Missing wait deadline')
    const until = Math.min(loop.deadline, time + milliseconds(step.interval))
    if (until > time) yield* perform({ op: 'sleep', ms: until - time, until })
    if (until >= loop.deadline || (yield* now()) >= loop.deadline) {
      yield* perform({
        op: 'limit',
        reason: 'timeout',
        attempts,
        canGuide: false,
        observations,
        condition: `waitUntil: ${step.waitUntil} → false`,
        last: value,
      })
      next.deadline = (yield* now()) + (step.timeout ? milliseconds(step.timeout) : runtime.pollTimeoutMs)
    }
    next.scope.last = currentScope(parent).last
  } else if (step.op === 'while' || step.op === 'repeat') {
    // Only the post-test has access to IDs declared inside the body.
    const visible = step.op === 'while' ? parent : frame
    const test = { ...frame, root: { last, names: visibleNames(visible) }, loops: [] }
    const predicate = step.op === 'while' ? step.while : step.until
    const done = step.op === 'repeat'
    if ((yield* condition(program, test, predicate, observations)) === done) return yield* finishLoop(frame, step, last)
    const limit = iterationLimit(runtime, step)
    if (limit && attempts >= limit) {
      const retry = yield* perform({
        op: 'limit',
        canGuide: !context.polling && canGuide(context, code, loop.start + 1, step.end - 1),
        reason: 'iterations',
        attempts,
        condition: `${done ? 'until' : 'while'}: ${predicate} → ${!done}`,
        // The question must not consume a failed alias the condition never read.
        last: 'error' in last ? null : yield* readSlot(last),
        observations,
      })
      const updates = new Map<string, Scope>()
      try {
        if (yield* refreshObservations({ ...context, frame: visible }, test.root, observations, updates)) {
          if ((yield* condition(program, test, predicate)) === done) return yield* finishLoop(frame, step, test.root.last)
          next.scope.last = test.root.last
        }
      } finally {
        // Write back after the last suspension, even on a handled error.
        // A loop's own result may now shadow the original binding.
        for (const [name, scope] of updates) scope.names[name] = test.root.names[name]
      }
      next.retryInstruction = retry.retryInstruction
    }
  }
  frame.loops[frame.loops.length - 1] = next
  frame.pc = loop.start + 1
}
