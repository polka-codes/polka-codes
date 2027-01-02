import type { Catalog, WorkflowBundle } from '../bundle.js'
import type { ModelTier, Program, Selection, Value } from '../program.js'
import type { Result } from '../result.js'

export type Runtime = {
  bundle: WorkflowBundle
  catalog?: Catalog
  pollTimeoutMs: number
  // A host-owned event can check a handler's verdict and supply the next
  // payload. Save that payload in history before calling another handler.
  finishHook?: (result: Value, input: Value) => Result<Value>
  /** The host already checks its own allowance before every iteration. */
  iterationBudget?: 'host'
}

export type StepContext = {
  runtime: Runtime
  frame: Frame
  program: Program
  readonly: boolean
  polling: boolean
}

export type Invocation = {
  name: string
  input: Value
  context?: Value
  selection?: Selection
  readonly: boolean
  polling: boolean
  policies: string[]
  owners?: Record<string, { state: Record<string, Value>; selection?: Selection }>
  hook?: { name: string; count: number }
  // Async iterations and retries execute only the captured part of the program.
  block?: Block
}

type Block = {
  start: number
  end: number
  state: Record<string, Value>
  scope: Scope
  completed?: Record<string, Pick<Child, 'tolerate' | 'result'>>
}

type ResultWrapper = 'continue' | { workflow: string }
export type Observation = { id: string; invocation: Invocation; wrappers: ResultWrapper[] }
export type Resolved = { value: Value; observation?: Observation; retryInstruction?: string }
type Settled = Resolved | { error: string; observation?: Observation }
export type Slot = Settled | { handles: string[]; list: boolean; tolerate: boolean }
export type Scope = {
  last: Slot
  names: Record<string, Slot>
}

export type EachItems = { tier: ModelTier; items: string[] } | { tier?: undefined; items: Value[] }
export type Loop = (EachItems | { tier?: undefined; items?: undefined }) & {
  start: number
  scope: Scope
  index: number
  label?: string
  retryInstruction?: string
  results?: Value[]
  handles?: string[]
  failure?: string
  deadline?: number
  observation?: Observation
}

export type Child = { tolerate: boolean; result?: Result<Value>; observation?: Observation; checkpoint?: Checkpoint }

export type Frame = Omit<Invocation, 'block'> & {
  end?: number
  id: string
  pc: number
  label?: string
  root: Scope
  state: Record<string, Value>
  loops: Loop[]
  // Only the current instruction's resolved operands and completed subcalls.
  history: Result<Slot>[]
  children: Record<string, Child>
}

export type ContextEntry = { file: string } | { directory: string } | { value: Value }

export type WorkflowLimit = {
  op: 'limit'
  reason: 'iterations' | 'timeout'
  attempts: number
  condition: string
  last: Value
  observations: Record<string, Value>
  canGuide: boolean
}

export type Operation =
  | { op: 'selectModels'; tier: ModelTier; limit: number }
  | { op: 'evaluate'; expression: string; bindings: Record<string, Value> }
  | {
      op: 'prompt'
      role?: string
      prompt: string
      input: Value
      extra: Value
      context: Value
      tools: string[]
      skills?: string[]
      selection: Selection
      output?: Value
    }
  | { op: 'tool'; tool: string; input: Value }
  | { op: 'command'; command: string; input: Value }
  | { op: 'script'; script: string; bindings: Record<string, Value>; input: Value }
  | { op: 'context'; entries: ContextEntry[] }
  | { op: 'ask' | 'confirm' | 'pause'; message: string }
  | { op: 'approve'; proposal: Value }
  | { op: 'sleep'; ms: number; until?: number }
  | { op: 'now' | 'check' }
  | WorkflowLimit
  | { op: 'hook'; name: string; input: Value }
  | { op: 'native'; invocation: Invocation }
  | { op: 'launch'; invocation: Invocation; tolerate: boolean }
  | { op: 'join'; handle: string; group?: string[]; unobserved?: boolean }

export type Request = {
  /** The current call or step handles ordinary failures. A later await may have its own handler. */
  tolerate?: boolean
  id: string
  frame: string
  workflow: string
  line: number
  readonly: boolean
  polling: boolean
  label?: string
  guidance?: string[]
  progress: { op: string; attempt: number; total?: number; label?: string }[]
  operation: Operation
}

export type Checkpoint = {
  run: string
  origin?: Pick<Request, 'label' | 'progress' | 'guidance'>
  sequence: number
  ticks: number
  frames: Frame[]
  pending?: Request
  delivery?: 'reconcile' | 'paused'
  // A host stop ends the entire run. A child result can be caught by its caller.
  stop?: string
  result?: Result<Value>
  observation?: Observation
}

export function* activeCheckpoints(root: Checkpoint): Generator<Checkpoint> {
  yield root
  for (const frame of root.frames) {
    for (const child of Object.values(frame.children)) {
      if (child.checkpoint) yield* activeCheckpoints(child.checkpoint)
    }
  }
}

export type StepEffect = Operation | { op: 'call'; invocation: Invocation }
export type Effects<T> = Generator<StepEffect, T, Result<Slot>>

export class OperationFailure extends Error {}

export function* perform(action: StepEffect): Effects<Resolved> {
  const result = yield action
  if (!result.success) throw new OperationFailure(result.error)
  if (!('value' in result.data)) throw new Error('Expected a resolved operation result')
  return result.data
}

// A captured block can change models without changing the workflow that owns a hook.
export function hookOwners({ program, frame }: StepContext): Invocation['owners'] {
  if (!program.hooks || frame.hook) return frame.owners
  const selection = frame.owners?.[frame.name]?.selection ?? frame.selection
  return { ...frame.owners, [frame.name]: { state: frame.state, selection } }
}

export function currentScope(frame: Frame): Scope {
  return frame.loops.at(-1)?.scope ?? frame.root
}

export function wrapObservation(observation: Observation | undefined, wrapper: ResultWrapper) {
  return observation && { ...observation, wrappers: [...observation.wrappers, wrapper] }
}

export function continued(result: Settled): Resolved {
  return {
    value: 'error' in result ? { ok: false, error: result.error } : { ok: true, value: result.value },
    observation: wrapObservation(result.observation, 'continue'),
  }
}
