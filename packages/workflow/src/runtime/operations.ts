import { agentTools } from '../bundle.js'
import { workflowContract } from '../contract.js'
import { applySelection, type Instruction, modelSchema, promptOutput, type Selection, type Value, valueSchema } from '../program.js'
import {
  type ContextEntry,
  currentScope,
  type Effects,
  type Frame,
  type Invocation,
  perform,
  type Resolved,
  type Slot,
  type StepContext,
  wrapObservation,
} from './execution.js'
import { awaitValues, bindings, message, resolve } from './values.js'

type Action = Exclude<Instruction, { op: 'next' | 'set' } | { end: number }>

export function validate(
  context: StepContext,
  contract: Value | undefined,
  result: Value,
  kind: string,
  workflow = context.frame.name,
): Value {
  if (contract === undefined) return result
  const schema = workflowContract(contract, context.runtime.catalog?.contracts ?? new Map())
  const parsed = schema.safeParse(result)
  if (!parsed.success) throw new Error(`Invalid ${kind} for ${workflow}`)
  return valueSchema.parse(parsed.data)
}

export function validateOutput(context: StepContext, result: Resolved, workflow = context.frame.name): Resolved {
  const { output, steps } = context.runtime.bundle.programs[workflow]
  if (output === undefined) return result
  const kind = steps.length === 1 && steps[0].op === 'prompt' ? 'prompt result' : 'output'
  return {
    value: validate(context, output, result.value, kind, workflow),
    observation: wrapObservation(result.observation, { workflow }),
  }
}

function* selection(context: StepContext, source: Selection<string>): Effects<Selection> {
  const model = source.model ? modelSchema.parse(yield* resolve(context.program, context.frame, source.model)) : undefined
  return { model, effort: source.effort }
}

// Async blocks capture this value. Serial loops derive it from their active cursor.
export function activeSelection(frame: Frame): Selection {
  let current = frame.selection ?? {}
  for (const loop of frame.loops) {
    if (loop.tier) current = applySelection(current, { model: loop.tier, modelRef: loop.items[loop.index] })
  }
  return current
}

export function* defaults(context: StepContext): Effects<Selection> {
  const { program, frame } = context
  // Only a matching tier can contribute default effort to a pinned choice.
  if (frame.selection?.modelRef && frame.selection.model !== program.model) return frame.selection
  return applySelection(yield* selection(context, program), frame.selection ?? {})
}

export function* launch(invocation: Invocation, tolerate: boolean): Effects<string> {
  const { value } = yield* perform({ op: 'launch', invocation, tolerate })
  if (typeof value !== 'string') throw new Error('Missing child handle')
  return value
}

export function* operation(context: StepContext, step: Action): Effects<Slot> {
  const { program, frame, runtime, readonly, polling } = context
  const input = 'input' in step && step.input !== undefined ? yield* resolve(program, frame, step.input) : null
  switch (step.op) {
    case 'prompt': {
      const tools = [...agentTools(step.tools ?? program.tools, runtime.catalog ?? {})]
      const extraContext = step.context !== undefined ? yield* resolve(program, frame, step.context) : null
      const result = yield* perform({
        op: 'prompt',
        prompt: step.prompt,
        role: program.prompt,
        input: frame.input,
        extra: input,
        context:
          extraContext === null ? (frame.context ?? null) : frame.context === undefined ? extraContext : [frame.context, extraContext],
        selection: applySelection(activeSelection(frame), yield* selection(context, step)),
        tools,
        skills: step.skills ?? program.skills ?? [],
        output: promptOutput(step, frame.hook ? undefined : program),
      })
      return { value: validate(context, step.output, result.value, 'prompt result') }
    }
    case 'call': {
      const extraContext = step.context === undefined ? undefined : yield* resolve(program, frame, step.context)
      const active = activeSelection(frame)
      const override = yield* selection(context, step)
      const invocation: Invocation = {
        name: step.call,
        input,
        policies: frame.policies,
        readonly,
        polling,
        context: extraContext,
        selection: active.modelRef && !override.model ? applySelection(active, override) : override,
      }
      if (step.async) {
        const tolerate = step.onError === 'continue'
        return { handles: [yield* launch(invocation, tolerate)], list: false, tolerate }
      }
      return yield* perform({ op: 'call', invocation })
    }
    case 'hook': {
      const { value: count } = yield* perform({ op: 'hook', name: step.hook, input })
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) throw new Error('Invalid hook occurrence')
      let value = input
      for (const owner of frame.policies) {
        if (!Object.hasOwn(runtime.bundle.programs[owner].hooks ?? {}, step.hook)) continue
        const result = yield* perform({
          op: 'call',
          invocation: {
            name: owner,
            hook: { name: step.hook, count },
            input: value,
            policies: frame.policies,
            readonly,
            polling,
          },
        })
        value = result.value
      }
      return { value }
    }
    case 'command':
      return yield* perform({ op: 'command', command: step.command, input })
    case 'tool':
      return yield* perform({ op: 'tool', tool: step.tool, input })
    case 'script':
      return yield* perform({ op: 'script', script: step.script, input, bindings: yield* bindings(program, frame, step.script) })
    case 'context': {
      // Only literal descriptors can initiate reads. A referenced tool result
      // may itself contain a field named "file" or "directory".
      const entries: ContextEntry[] = []
      for (const entry of step.context) {
        if (typeof entry === 'string') entries.push({ value: yield* resolve(program, frame, entry) })
        else if ('file' in entry) entries.push({ file: yield* message(program, frame, entry.file) })
        else entries.push({ directory: yield* message(program, frame, entry.directory) })
      }
      return yield* perform({ op: 'context', entries })
    }
    case 'await':
      return yield* awaitValues(program, frame, step)
    case 'ask':
    case 'confirm':
    case 'pause': {
      const text = step.op === 'ask' ? step.ask : step.op === 'pause' ? step.pause : step.confirm
      const result = yield* perform({ op: step.op, message: yield* message(program, frame, text) })
      return step.op === 'pause' ? currentScope(frame).last : result
    }
    case 'approve':
      return yield* perform({ op: 'approve', proposal: yield* resolve(program, frame, step.approve) })
    case 'sleep':
      yield* perform({ op: 'sleep', ms: milliseconds(step.sleep) })
      return currentScope(frame).last
  }
}

const units = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }
export function milliseconds(value: string) {
  for (const [unit, scale] of Object.entries(units)) {
    if (!value.endsWith(unit)) continue
    const duration = Number(value.slice(0, -unit.length)) * scale
    if (Number.isSafeInteger(duration)) return duration
  }
  throw new Error(`Invalid duration ${value}`)
}
