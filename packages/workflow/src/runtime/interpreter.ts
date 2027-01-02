import { callInput } from '../contract.js'
import type { Instruction, Program, Value } from '../program.js'
import { err, ok, type Result } from '../result.js'
import {
  type Checkpoint,
  type Child,
  continued,
  currentScope,
  type Effects,
  type Frame,
  hookOwners,
  type Invocation,
  type Operation,
  OperationFailure,
  type Request,
  type Runtime,
  type Slot,
  type StepContext,
} from './execution.js'
import { enterLoop, finish, iterationLimit, nextIteration } from './loops.js'
import { defaults, operation, validate, validateOutput } from './operations.js'
import { condition, label, resolveObject, resolveResult } from './values.js'

function createFrame(runtime: Runtime, id: string, invocation: Invocation): Frame {
  const program = runtime.bundle.programs[invocation.name]
  if (!program) throw new Error(`Missing program ${invocation.name}`)
  const { block, ...call } = invocation
  const { name, policies } = call
  const input = invocation.hook ? invocation.input : callInput(program.input, invocation.input)
  return {
    ...call,
    input,
    policies: program.hooks && !policies.includes(name) ? [...policies, name] : policies,
    readonly: invocation.readonly || !!program.permissions?.includes('readonly'),
    id,
    pc: block?.start ?? -1,
    end: block?.end,
    root: block ? { last: block.scope.last, names: { ...block.scope.names } } : { last: { value: input }, names: {} },
    state: block?.state ?? {},
    loops: [],
    children: { ...block?.completed },
    history: [],
  }
}

export function startWorkflow(runtime: Runtime, run: string, input: Value, options: Partial<Invocation> = {}): Checkpoint {
  const { entry, policies } = runtime.bundle
  const frame = createFrame(runtime, run, { name: entry, input, policies, readonly: false, polling: false, ...options })
  return { run, sequence: 0, ticks: 0, frames: [frame] }
}

function completeChild(child: Child, result: Result<Value>) {
  child.result = result
  if (child.checkpoint?.observation) child.observation = child.checkpoint.observation
  delete child.checkpoint
}

// Only a host can settle a pending visit. Policy blocks, cancellations, exhausted
// budgets and uncertain writes must stay suspended or terminate outside this path.
export function settle(checkpoint: Checkpoint, id: string, response: Result<Value>): boolean {
  const pending = checkpoint.pending
  if (!pending || pending.id !== id) return false
  const frame = checkpoint.frames.at(-1)
  // A native specialist launched asynchronously has no YAML caller frame
  // in this branch. Its single request is the entire child execution.
  if (!frame && pending.operation.op === 'native' && checkpoint.run === id) {
    delete checkpoint.pending
    checkpoint.result = response
    return true
  }
  if (!frame || frame.id !== pending.frame) throw new Error('Mismatched invocation')
  delete checkpoint.pending
  const action = pending.operation
  if (isDecision(action.op) && (!response.success || (action.op === 'confirm' && response.data !== true))) {
    checkpoint.stop = `${pending.workflow} line ${pending.line}: ${response.success ? 'Confirmation declined' : response.error}`
    return true
  }
  if (action.op === 'check') {
    checkpoint.ticks = 0
    if (!response.success) checkpoint.stop = response.error
    return true
  }
  if (action.op === 'limit') {
    if (!response.success) {
      checkpoint.stop = response.error
      return true
    }
    const choice = response.data
    const retry = choice && typeof choice === 'object' && !Array.isArray(choice) && choice.action === 'retry'
    if (choice !== true && !retry) checkpoint.stop = 'Retry declined'
    else {
      const retryInstruction = retry && action.canGuide && typeof choice.instruction === 'string' ? choice.instruction : undefined
      frame.history.push(ok({ value: true, retryInstruction }))
    }
    return true
  }
  if (action.op === 'join' && Object.hasOwn(frame.children, action.handle)) {
    const child = frame.children[action.handle]
    completeChild(child, response)
    if (action.unobserved) {
      if (!response.success && !child.tolerate) {
        if (frame.hook) checkpoint.stop = response.error
        else complete(checkpoint, response)
      }
      return true
    }
  }
  if (action.op === 'launch' && (response.success || action.tolerate)) {
    // The launch visit is also the child identity, including a failed dispatch.
    frame.children[id] = { tolerate: action.tolerate, result: response.success ? undefined : response }
    frame.history.push(ok({ value: id }))
    return true
  }
  frame.history.push(response.success ? ok({ value: response.data }) : response)
  return true
}

function codeFor(program: Program, frame: Frame) {
  const code = frame.hook ? program.hooks?.[frame.hook.name] : program.steps
  if (!code) throw new Error('Missing hook')
  return code
}

function* instruction(context: StepContext, code: Instruction[], step: Instruction | undefined): Effects<Slot | undefined> {
  const { frame, program } = context
  if (frame.pc === -1) {
    const owner = frame.hook && frame.owners?.[frame.name]
    const input = frame.hook ? frame.input : validate(context, program.input, frame.input, 'input')
    const initial = { ...frame, input, root: { last: { value: input }, names: {} } }
    const state = owner?.state ?? (yield* resolveObject(program, initial, program.state ?? {}))
    const selection = owner?.selection ?? (yield* defaults({ ...context, frame: { ...initial, state } }))
    frame.input = input
    frame.root = initial.root
    frame.state = state
    frame.selection = selection
    frame.pc = 0
    return
  }
  if (!step || frame.pc === frame.end) {
    const useContract = !frame.hook && frame.end === undefined
    const result = yield* resolveResult(program, frame, useContract && program.return !== undefined ? program.return : '$')
    if (frame.hook && frame.end === undefined && context.runtime.finishHook) {
      const next = context.runtime.finishHook(result.value, frame.input)
      if (!next.success) throw new Error(`${frame.name} failed ${frame.hook.name}: ${next.error}`)
      return { value: next.data }
    }
    return useContract ? validateOutput(context, result) : result
  }
  if (step.op === 'next') {
    const head = code[step.start]
    if (!('end' in head)) throw new Error('Missing loop header')
    yield* nextIteration(context, head, code)
    return
  }
  if (step.if !== undefined && !(yield* condition(program, frame, step.if))) {
    frame.pc = 'end' in step ? step.end : frame.pc + 1
    return
  }
  if (step.label && step.op !== 'each') frame.label = yield* label(program, frame, step.label)
  if ('end' in step) {
    yield* enterLoop(context, step)
    return
  }
  let result: Slot
  if (step.op === 'set') {
    frame.state = { ...frame.state, ...(yield* resolveObject(program, frame, step.set)) }
    result = currentScope(frame).last
  } else result = yield* operation(context, step)
  if (step.onError === 'continue' && !('handles' in result)) result = continued(result)
  finish(frame, step.id, result)
}

function errorHandler(frame: Frame, code: Instruction[], step: Instruction | undefined) {
  if (step && step.op !== 'next' && step.onError === 'continue' && !('end' in step)) return { step }
  for (let index = frame.loops.length - 1; index >= 0; index--) {
    const loop = frame.loops[index]
    const head = code[loop.start]
    if (!('end' in head) || head.onError !== 'continue') continue
    // An async iteration handles failure in its child result, not the launcher.
    if (head.op === 'each' && head.async) return
    return { head, loop, index }
  }
}

function isDecision(op: string | undefined) {
  return op === 'approve' || op === 'confirm' || op === 'ask' || op === 'pause'
}

// A mandatory hook or decision interrupts the chain of enclosing error handlers.
function required(frame: Frame, step: Instruction | undefined) {
  return frame.hook || isDecision(step?.op)
}

export function handlesFailure(runtime: Runtime, frame: Frame, inherited: boolean) {
  const code = codeFor(runtime.bundle.programs[frame.name], frame)
  const step = frame.pc === frame.end ? undefined : code[frame.pc]
  return !required(frame, step) && (inherited || !!errorHandler(frame, code, step))
}

function recover(frame: Frame, code: Instruction[], step: Instruction | undefined, error: string) {
  const handler = errorHandler(frame, code, step)
  if (!handler) return false
  if (handler.step) finish(frame, handler.step.id, { value: { ok: false, error } })
  else if (handler.head.op === 'each') {
    frame.loops.length = handler.index + 1
    handler.loop.failure = error
    frame.pc = handler.head.end - 1
  } else {
    frame.loops.length = handler.index
    finish(frame, handler.head.id, { value: { ok: false, error } }, handler.head.end)
  }
  return true
}

function complete(checkpoint: Checkpoint, result: Result<Slot>) {
  const frame = checkpoint.frames.pop()
  // A returned wait may be refreshed after the caller has lost this frame.
  // Retain only completed results referenced by its captured inputs.
  const block = result.success && 'value' in result.data && result.data.observation?.invocation.block
  if (frame && block) {
    for (const slot of [block.scope.last, ...Object.values(block.scope.names)]) {
      if (!('handles' in slot)) continue
      for (const id of slot.handles) {
        const child = frame.children[id]
        if (child?.result) {
          block.completed ??= {}
          block.completed[id] = { tolerate: child.tolerate, result: child.result }
        }
      }
    }
  }
  const parent = checkpoint.frames.at(-1)
  if (parent) parent.history.push(result)
  else if (!result.success) checkpoint.result = result
  else if ('value' in result.data) {
    checkpoint.result = ok(result.data.value)
    if (checkpoint.origin && frame?.end === undefined && result.data.observation) checkpoint.observation = result.data.observation
  } else throw new Error('Expected a completed result')
}

// Stop a failed invocation before it can issue other work. Only an actual
// join on the failed group can consume that error (including an explicit
// await whose first operand is still running).
export function stopFailedGroup(
  runtime: Runtime,
  checkpoint: Checkpoint,
  request: Request,
): 'settled' | 'resolve' | Result<never> | undefined {
  for (const [index, frame] of checkpoint.frames.entries()) {
    const failed = Object.entries(frame.children).find(([, child]) => !child.tolerate && child.checkpoint?.result?.success === false)
    const outcome = failed?.[1].checkpoint?.result
    if (!failed || !outcome || outcome.success) continue
    // A mandatory hook fails the whole run, including when its caller is
    // itself a tolerant child or never explicitly reads the result.
    if (frame.hook) return err(`${frame.name}#${frame.hook.name}: ${outcome.error}`)
    const [handle] = failed
    const op = request.operation
    const loop = frame.loops.at(-1)
    if (frame.id === request.frame && loop?.handles?.includes(handle)) {
      // The remaining items have not started. Expose the failed group to
      // the next instruction just as if it had failed in the last batch.
      delete checkpoint.pending
      frame.history = []
      frame.loops.pop()
      const head = codeFor(runtime.bundle.programs[frame.name], frame)[loop.start]
      if (head.op !== 'each') throw new Error('Missing async loop')
      finish(frame, head.id, { handles: loop.handles, list: true, tolerate: false }, head.end)
      return 'settled'
    }
    // Conditions and display labels may still decide which handle is
    // being joined. No other work is admitted while resolving them.
    if (frame.id === request.frame && (op.op === 'evaluate' || op.op === 'check')) return 'resolve'
    if (frame.id === request.frame && op.op === 'join' && !op.unobserved) {
      const target = frame.children[op.handle]
      if (target?.checkpoint?.result && (target.checkpoint.result.success || target.tolerate)) {
        settle(checkpoint, request.id, target.checkpoint.result)
        return 'settled'
      }
      const group = op.group ?? [op.handle]
      if (group.includes(handle)) {
        for (const id of group) {
          const child = frame.children[id]
          if (!child?.checkpoint) continue
          completeChild(child, child.checkpoint.result ?? outcome)
        }
        delete checkpoint.pending
        return 'settled'
      }
    }
    delete checkpoint.pending
    checkpoint.frames.length = index + 1
    complete(checkpoint, outcome)
    return 'settled'
  }
}

function request(context: StepContext, checkpoint: Checkpoint, id: string, operation: Operation): Request {
  const { frames, origin } = checkpoint
  const { frame, readonly, polling } = context
  const guidance = [...(origin?.guidance ?? [])]
  const progress = frames.flatMap((active) =>
    active.loops.map((loop) => {
      if (loop.retryInstruction) guidance.push(loop.retryInstruction)
      const head = codeFor(context.runtime.bundle.programs[active.name], active)[loop.start]
      const attempt = loop.index + 1
      const limit = iterationLimit(context.runtime, head)
      const total = limit ? Math.max(attempt, limit) : loop.items?.length
      return { op: head.op, attempt, total, label: loop.label }
    }),
  )
  return {
    id,
    frame: frame.id,
    workflow: frame.name,
    line: codeFor(context.program, frame)[frame.pc]?.line ?? 1,
    label: frames.findLast((active) => active.label)?.label ?? origin?.label,
    readonly,
    polling,
    ...(!polling && guidance.length ? { guidance } : {}),
    progress: origin ? [...origin.progress, ...progress] : progress,
    operation,
  }
}

const CHECK_INTERVAL = 64

/** Advance through local instructions, stopping before every observable host operation.
 * Replay only the current instruction's resolved operands after suspension. Each
 * call keeps its own history so a child can suspend without restarting its caller.
 */
export function advance(runtime: Runtime, checkpoint: Checkpoint, budget: Pick<Checkpoint, 'ticks'> = checkpoint): Request | Result<Value> {
  if (checkpoint.stop !== undefined) return err(checkpoint.stop)
  if (checkpoint.pending) return checkpoint.pending
  while (!checkpoint.result) {
    const frame = checkpoint.frames.at(-1)
    if (!frame) throw new Error('No active workflow')
    const program = runtime.bundle.programs[frame.name]
    const code = codeFor(program, frame)
    const step = frame.pc === frame.end ? undefined : code[frame.pc]
    const active = [...frame.loops.map((loop) => code[loop.start]), step]
    const polling = frame.polling || active.some((s) => s?.op === 'waitUntil')
    const readonly = polling || frame.readonly || active.some((s) => s && s.op !== 'next' && s.permissions?.includes('readonly'))
    const context = { frame, program, runtime, readonly, polling }
    const nextId = () => `${checkpoint.run}.${++checkpoint.sequence}`
    const suspend = (operation: Operation) => {
      checkpoint.pending = request(context, checkpoint, nextId(), operation)
      // Local scheduling does not reach the host's cancellation check.
      if (operation.op !== 'launch' && operation.op !== 'join') budget.ticks = 0
      return checkpoint.pending
    }
    if (budget.ticks >= CHECK_INTERVAL) {
      return suspend({ op: 'check' })
    }
    if (!step && frame.pc >= 0) {
      const unobserved = Object.keys(frame.children).find((handle) => !frame.children[handle].result)
      if (unobserved) return suspend({ op: 'join', handle: unobserved, unobserved: true })
    }
    try {
      const iterator = instruction(context, code, step)
      let progress = iterator.next()
      for (const previous of frame.history) progress = iterator.next(previous)
      while (!progress.done) {
        const effect = progress.value
        // A captured block already has its original hook owners.
        if ('invocation' in effect && !effect.invocation.block) {
          effect.invocation.owners = hookOwners(context)
        }
        if (effect.op === 'call' && runtime.bundle.programs[effect.invocation.name]) {
          checkpoint.frames.push(createFrame(runtime, nextId(), effect.invocation))
          break
        }
        if (effect.op === 'join') {
          const saved = frame.children[effect.handle]?.result
          if (saved) {
            const response = saved.success ? ok({ value: saved.data }) : saved
            frame.history.push(response)
            progress = iterator.next(response)
            continue
          }
        }
        const operation: Operation = effect.op === 'call' ? { op: 'native', invocation: effect.invocation } : effect
        return suspend(operation)
      }
      if (!progress.done) continue
      if (progress.value) complete(checkpoint, ok(progress.value))
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      // Failure to resolve a required user decision cannot turn into a
      // successful continuation in this step, a surrounding loop or a parent.
      if (!(error instanceof OperationFailure) || required(frame, step)) {
        return err(`${frame.name} line ${step?.line ?? 1}: ${reason}`)
      }
      if (!recover(frame, code, step, reason)) complete(checkpoint, err(reason))
    }
    frame.history = []
    delete frame.label
    budget.ticks++
  }
  return checkpoint.result
}
