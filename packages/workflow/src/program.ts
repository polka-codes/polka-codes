import { z } from 'zod'

export const valueSchema = z.json()
export type Value = z.infer<typeof valueSchema>
const text = z.string().regex(/\S/)
const identifier = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/)
const localName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/)
export const qualifiedName = /^(system|repo|user|task)\/[a-zA-Z][a-zA-Z0-9_-]*$/
const bindings = z.record(identifier, valueSchema)
export const expression = z.string().regex(/^\$(?!\$)/)
// A single leading dollar defers the value to execution. Two escape one.
export function literalString(value: string) {
  if (!value.startsWith('$')) return value
  if (value.startsWith('$$')) return value.slice(1)
}

const condition = z.union([z.boolean(), expression])
const duration = z.string().regex(/^[1-9]\d*(ms|s|m|h|d)$/)
const list = z.array(text)
const block = z.array(z.unknown()).min(1)
export const modelSchema = z.enum(['default', 'auto', 'lite', 'standard', 'advanced', 'vision'])
const tier = modelSchema.exclude(['default', 'auto'])
export type ModelTier = z.infer<typeof tier>
const modelSource = z.strictObject({ models: tier, limit: z.number().int().positive() })
const eachSource = z.union([expression, z.array(valueSchema), modelSource], {
  error: `Expected a list, expression or { models: ${tier.options.join(' | ')}, limit: positive integer }`,
})
export type EachSource = z.infer<typeof eachSource>
const selection = {
  model: z.union([modelSchema, expression]).optional(),
  effort: z.enum(['default', 'high', 'xhigh']).optional(),
}
const agent = {
  ...selection,
  tools: list.optional(),
  skills: list.optional(),
}
const permissions = z.array(z.literal('readonly')).optional()
export const definitionSchema = z
  .strictObject({
    name: localName,
    description: text.optional(),
    input: valueSchema.optional(),
    output: valueSchema.optional(),
    state: bindings.optional(),
    ...agent,
    permissions,
    prompt: text.optional(),
    steps: block.optional(),
    hooks: z.record(localName, block).optional(),
    return: valueSchema.optional(),
  })
  .refine((d) => d.prompt || d.steps || Object.keys(d.hooks ?? {}).length, 'Expected a prompt, steps or hooks')
  .refine(
    (d) => d.prompt || d.steps || (d.input === undefined && d.output === undefined && d.return === undefined),
    'A hook policy receives each event as input and returns the last step result.',
  )

const common = {
  id: identifier.optional(),
  if: condition.optional(),
  label: text.optional(),
  permissions,
  onError: z.enum(['stop', 'continue']).optional(),
}
const input = valueSchema.optional()
const asyncFlag = z.boolean().optional()
const maxIterations = z.number().int().positive().max(100).optional()

// The compiler derives the discriminant from the operation key. Reject irrelevant
// modifiers rather than silently dropping a misspelled policy or loop bound.
export const stepSchema = z.discriminatedUnion('op', [
  z.strictObject({
    ...common,
    op: z.literal('call'),
    call: z.string().regex(qualifiedName),
    input,
    context: input,
    async: asyncFlag,
    ...selection,
  }),
  z.strictObject({ ...common, op: z.literal('prompt'), prompt: text, input, context: input, output: valueSchema.optional(), ...agent }),
  z.strictObject({ ...common, op: z.literal('tool'), tool: text, input }),
  z.strictObject({ ...common, op: z.literal('command'), command: text, input }),
  z.strictObject({ ...common, op: z.literal('script'), script: text, input }),
  z.strictObject({
    ...common,
    op: z.literal('context'),
    context: z.array(z.union([z.strictObject({ file: text }), z.strictObject({ directory: text }), expression])).min(1),
  }),
  z.strictObject({ ...common, op: z.literal('hook'), hook: localName, input }),
  z.strictObject({ ...common, op: z.literal('set'), set: bindings }),
  z.strictObject({ ...common, op: z.literal('await'), await: z.union([expression, z.array(expression)]) }),
  z.strictObject({ ...common, op: z.literal('ask'), ask: text }),
  z.strictObject({ ...common, op: z.literal('confirm'), confirm: text }),
  z.strictObject({ ...common, op: z.literal('approve'), approve: valueSchema }),
  z.strictObject({ ...common, op: z.literal('pause'), pause: text }),
  z.strictObject({ ...common, op: z.literal('sleep'), sleep: duration }),
  z.strictObject({ ...common, op: z.literal('while'), while: condition, do: block, maxIterations }),
  z.strictObject({ ...common, op: z.literal('repeat'), repeat: block, until: condition, maxIterations }),
  z.strictObject({
    ...common,
    op: z.literal('each'),
    each: eachSource,
    do: block,
    async: asyncFlag,
  }),
  z.strictObject({
    ...common,
    op: z.literal('waitUntil'),
    waitUntil: condition,
    do: block,
    interval: duration,
    timeout: duration.optional(),
  }),
])

export function isModelSource(source: EachSource): source is z.infer<typeof modelSource> {
  return typeof source === 'object' && !Array.isArray(source)
}

export type SourceStep = z.infer<typeof stepSchema>
type Loop = Extract<SourceStep, { op: 'while' | 'repeat' | 'each' | 'waitUntil' }>
type WithJump<T> = T extends Loop ? Omit<T, 'do' | 'repeat'> & { end: number } : T
export type Instruction = { line: number } & (WithJump<SourceStep> | { op: 'next'; start: number })
export type LoopInstruction = Extract<Instruction, { end: number }>

export type WorkflowSourceDefinition = z.infer<typeof definitionSchema>
export type Program = Omit<WorkflowSourceDefinition, 'steps' | 'hooks'> & {
  steps: Instruction[]
  hooks?: Record<string, Instruction[]>
  // Only complex expressions and scripts need a list of variables for the isolate.
  bindings: Record<string, string[]>
}

export type Selection<Model extends string = z.infer<typeof modelSchema>> = {
  model?: Model
  /** Host-only binding. Never accepted from YAML. */
  modelRef?: string
  effort?: Program['effort']
}

// The linker sees model expressions. Execution applies the same precedence
// after resolving them. An inherited effort belongs to its original model.
export function applySelection<M extends string>(base: Selection<M>, override: Selection<M>): Selection<M | 'default'> {
  const previous = base.model ?? 'default'
  const model = override.model ?? previous
  const modelRef = override.model === undefined ? base.modelRef : override.modelRef
  return {
    model,
    effort: override.effort ?? (model === previous ? base.effort : undefined),
    ...(modelRef === undefined ? {} : { modelRef }),
  }
}

// Only a single prompt returning its result unchanged inherits the workflow
// contract. A hook always declares its own output.
export function promptOutput(step: Extract<Instruction, { op: 'prompt' }>, workflow?: Program) {
  return step.output ?? (workflow?.steps.length === 1 && workflow.return === undefined ? workflow.output : undefined)
}
