import { type Instruction, literalString, type Program, type Value } from '../program.js'
import {
  currentScope,
  type Effects,
  type Frame,
  OperationFailure,
  perform,
  type Resolved,
  type Scope,
  type Slot,
  wrapObservation,
} from './execution.js'

class ResultFailure extends OperationFailure {}

export function* readSlot(slot: Slot): Effects<Value> {
  if ('value' in slot) return slot.value
  if ('error' in slot) throw new ResultFailure(slot.error)
  const values: Value[] = []
  for (const handle of slot.handles) {
    const result = yield { op: 'join', handle, group: slot.handles.length > 1 ? slot.handles : undefined }
    if (!result.success) {
      if (!slot.tolerate) throw new ResultFailure(result.error)
      values.push({ ok: false, error: result.error })
    } else {
      if (!('value' in result.data)) throw new Error('Unresolved child result')
      values.push(slot.tolerate ? { ok: true, value: result.data.value } : result.data.value)
    }
  }
  return slot.list ? values : values[0]
}

export function visibleNames(frame: Frame): Record<string, Slot> {
  return Object.assign({}, frame.root.names, ...frame.loops.map((loop) => loop.scope.names))
}

export function observationOf(frame: Frame, slot?: Slot) {
  if (!slot || !('handles' in slot)) return slot?.observation
  if (slot.list) return
  const observation = frame.children[slot.handles[0]]?.observation
  return slot.tolerate ? wrapObservation(observation, 'continue') : observation
}

export function namedScope(frame: Frame, name: string): Scope {
  return frame.loops.findLast((loop) => Object.hasOwn(loop.scope.names, name))?.scope ?? frame.root
}

function resultSlot(frame: Frame, name: string) {
  return name === '$' ? currentScope(frame).last : namedScope(frame, name).names[name]
}

// Only forwarding an entire result preserves the recipe for refreshing it.
// An expression, projection or list can change the result's shape.
export function* resolveResult(program: Program, frame: Frame, template: Value): Effects<Resolved> {
  const slot = typeof template === 'string' && template.startsWith('$') ? resultSlot(frame, template) : undefined
  if (!slot) return { value: yield* resolve(program, frame, template) }
  if ('value' in slot) return slot
  return { value: yield* readSlot(slot), observation: observationOf(frame, slot) }
}

function* lookup(frame: Frame, name: string): Effects<Value> {
  switch (name) {
    case '$input':
      return frame.input
    case '$state':
      return frame.state
    case '$hook':
      if (frame.hook) return frame.hook
  }
  const slot = resultSlot(frame, name)
  if (!slot) throw new Error(`No result for ${name} in this block`)
  return yield* readSlot(slot)
}

export function* bindings(program: Program, frame: Frame, code: string): Effects<Record<string, Value>> {
  const values: Record<string, Value> = {}
  for (const name of program.bindings[code]) values[name] = yield* lookup(frame, name)
  return values
}

export function* resolveObject(program: Program, frame: Frame, template: Record<string, Value>): Effects<Record<string, Value>> {
  const entries: [string, Value][] = []
  for (const [key, value] of Object.entries(template)) entries.push([key, yield* resolve(program, frame, value)])
  return Object.fromEntries(entries)
}

// Only joins emitted by the actual await operands belong together. An
// earlier condition or label may itself join a different set of children.
export function* awaitValues(program: Program, frame: Frame, step: Extract<Instruction, { op: 'await' }>): Effects<Slot> {
  const refs = step.await
  if (!Array.isArray(refs)) {
    // Keep the original wait available for Retry when a single await
    // catches a deferred failure. Projections and lists are snapshots.
    const slot = step.onError === 'continue' && resultSlot(frame, refs)
    if (slot && 'error' in slot) return slot
    return yield* resolveResult(program, frame, refs)
  }
  const group = refs
    .flatMap((ref) => program.bindings[ref] ?? [ref.split('.')[0]])
    .flatMap((name) => {
      const slot = resultSlot(frame, name)
      return slot && 'handles' in slot ? slot.handles : []
    })
  const operands = resolveList(program, frame, refs)
  let next = operands.next()
  while (!next.done) {
    const op = next.value
    next = operands.next(yield op.op === 'join' ? { ...op, group } : op)
  }
  return { value: next.value }
}

function* resolveList(program: Program, frame: Frame, template: Value[]): Effects<Value[]> {
  const values: Value[] = []
  for (const value of template) values.push(yield* resolve(program, frame, value))
  return values
}

export function* resolve(program: Program, frame: Frame, template: Value, observed?: Record<string, Value>): Effects<Value> {
  if (Array.isArray(template)) return yield* resolveList(program, frame, template)
  if (template && typeof template === 'object') return yield* resolveObject(program, frame, template)
  if (typeof template !== 'string') return template
  const literal = literalString(template)
  if (literal !== undefined) return literal
  if (Object.hasOwn(program.bindings, template)) {
    const inputs = yield* bindings(program, frame, template)
    if (observed) {
      // Keep unrelated private state and call inputs out of the user-facing preview.
      for (const [name, value] of Object.entries(inputs))
        if (name !== '$state' && name !== '$input' && name !== '$hook') observed[name] = value
    }
    return (yield* perform({ op: 'evaluate', expression: template, bindings: inputs })).value
  }
  const [name, ...fields] = template.split('.')
  let value = yield* lookup(frame, name)
  if (observed && name !== '$input' && name !== '$state' && name !== '$hook') observed[name] = value
  for (const field of fields) {
    if ((Array.isArray(value) || typeof value === 'string') && field === 'length') value = value.length
    else if (value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, field)) value = value[field]
    else throw new Error(`Missing field in ${template}`)
  }
  if (observed && (name === '$state' || name === '$input' || name === '$hook')) observed[template] = value
  return value
}

export function* condition(program: Program, frame: Frame, template: Value, observed?: Record<string, Value>): Effects<boolean> {
  const result = yield* resolve(program, frame, template, observed)
  if (typeof result !== 'boolean') throw new Error('Expected a boolean condition')
  return result
}

export function* message(program: Program, frame: Frame, template: string): Effects<string> {
  const result = yield* resolve(program, frame, template)
  if (typeof result !== 'string' || !result.trim()) throw new Error('Expected a nonempty message')
  return result
}

// A missing display label falls back to the automatic name. A referenced
// result's failure still belongs to the workflow, even if read by a label.
export function* label(program: Program, frame: Frame, template: string): Effects<string | undefined> {
  try {
    return yield* message(program, frame, template)
  } catch (error) {
    if (error instanceof ResultFailure) throw error
    return undefined
  }
}
