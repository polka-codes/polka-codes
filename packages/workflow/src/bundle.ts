import { callInput, type NamedContracts, workflowContract } from './contract.js'
import { applySelection, type Instruction, isModelSource, type ModelTier, type Program, qualifiedName, type Selection } from './program.js'
import { err, ok, type Result } from './result.js'

export type WorkflowSource = 'system' | 'user' | 'repo' | 'task'
export type Definition = { source: WorkflowSource; program: Program }
export type WorkflowBundle = {
  entry: string
  programs: Record<string, Program>
  // Some operations run a typed adapter around a system definition. Pin that
  // definition too, without exposing its private inputs to ordinary calls.
  specialists?: Record<string, Program>
  policies: string[]
}

export type Catalog = {
  modelTiers?: ReadonlySet<ModelTier>
  contracts?: NamedContracts
  // These names identify supplied implementations. Permission is checked again at invocation.
  tools?: ReadonlySet<string>
  skills?: ReadonlySet<string>
  agentTools?: ReadonlySet<string>
  groups?: ReadonlyMap<string, readonly string[]>
  native?: ReadonlyMap<string, Program | null>
  // Hook names invoked by operation owners, including calls made by an agent.
  hooks?: ReadonlyMap<string, readonly string[]>
  canPoll?: (step: Instruction) => boolean
  checkModel?: (selection: Selection<string>) => string | undefined
  checkStep?: (step: Instruction, program: Program, event: string | undefined, readonly: boolean) => string | undefined
}

export function agentTools(requested: string[] | undefined, catalog: Catalog) {
  const tools = new Set(requested?.flatMap((tool) => catalog.groups?.get(tool) ?? [tool]))
  for (const tool of tools) {
    if (!(catalog.agentTools ?? catalog.tools)?.has(tool)) throw new Error(`Unknown agent tool ${tool}`)
  }
  return tools
}

export function promptAgentTools(step: Extract<Instruction, { op: 'prompt' }>, allowed: ReadonlySet<string>, catalog: Catalog) {
  if (!step.tools) return allowed
  const tools = agentTools(step.tools, catalog)
  for (const tool of tools) {
    if (!allowed.has(tool)) throw new Error(`Prompt cannot add tool ${tool}`)
  }
  return tools
}

export function validateWorkflowOutput(program: Program, contracts: NamedContracts) {
  if (program.output === undefined) return
  const schema = workflowContract(program.output, contracts, true)
  if (program.return !== undefined && !schema.safeParse(program.return).success)
    throw new Error('Invalid return value for workflow output contract')
}

export function linkWorkflows(
  entry: string,
  definitions: readonly Definition[],
  catalog: Catalog = {},
  policies: readonly string[] = [],
): Result<WorkflowBundle> {
  const available = new Map<string, Program>()
  for (const { source, program } of definitions) {
    const name = `${source}/${program.name}`
    if (available.has(name) || catalog.native?.has(name)) return err(`Duplicate workflow ${name}`)
    available.set(name, program)
  }
  const linker = resolveBundle(entry, catalog, policies)
  let request = linker.next()
  while (!request.done) request = linker.next(available.get(request.value))
  return request.value
}

export async function loadWorkflows(
  entry: string,
  read: (name: string) => Promise<Result<Program>>,
  catalog: Catalog = {},
  policies: readonly string[] = [],
): Promise<Result<WorkflowBundle>> {
  const linker = resolveBundle(entry, catalog, policies)
  let request = linker.next()
  while (!request.done) {
    const result = await read(request.value)
    request = result.success ? linker.next(result.data) : linker.throw(new Error(`${request.value}: ${result.error}`))
  }
  return request.value
}

type Resolve<T> = Generator<string, T, Program | undefined>
type Access = 'writable' | 'readonly' | 'polling'
type Visit = { hook?: string; event?: string; inherited?: Access; override?: Selection<string>; bound?: boolean }

// Build time supplies an in-memory map. At runtime the same traversal requests
// only reachable programs, leaving durable reads and interruption with the host.
function* resolveBundle(entry: string, catalog: Catalog, policies: readonly string[]): Resolve<Result<WorkflowBundle>> {
  if (new Set(policies).size !== policies.length) return err('Duplicate workflow hook policy')
  const contracts = catalog.contracts ?? new Map()
  const pinned = new Map<string, Program>()
  const specialists = new Map<string, Program>()
  const stack = new Map<string, { selection: Selection<string>; bound: boolean }>()
  const checked = new Set<string>()
  let location = entry

  function checkModel(selection: Selection<string>) {
    const issue = catalog.checkModel?.(selection)
    if (issue) throw new Error(issue)
  }

  function* resolve(name: string): Resolve<Program> {
    if (!qualifiedName.test(name) || catalog.native?.has(name)) throw new Error(`Unknown workflow ${name}`)
    const program = pinned.get(name) ?? (yield name)
    if (!program) throw new Error(`Unknown workflow ${name}`)
    if (!name.endsWith(`/${program.name}`)) throw new Error(`Expected ${name}, found a definition for ${program.name}`)
    pinned.set(name, program)
    return program
  }

  function* visit(name: string, parents: readonly string[], options: Visit = {}): Resolve<void> {
    const { hook, event = hook, inherited = 'writable', override = {} } = options
    const program = yield* resolve(name)
    if (!hook && !program.steps.length) throw new Error(`Hook policy ${name} cannot run as a workflow`)
    const key = hook ? `${name}#${hook}` : name
    if (stack.has(key)) throw new Error(`Recursive workflow: ${[...stack.keys(), key].join(' → ')}`)
    const scope = program.hooks && !parents.includes(name) ? [...parents, name] : parents
    // A hook runs with its owner's selection even if a child emitted it.
    const owner = hook ? stack.get(name) : undefined
    const selection = owner?.selection ?? applySelection(program, override)
    const inheritedBinding = owner?.bound ?? options.bound ?? false
    const scopeKey = JSON.stringify([key, event, inherited, selection, inheritedBinding, scope.map((owner) => [owner, stack.get(owner)])])
    if (checked.has(scopeKey)) return
    const caller = location
    location = key
    stack.set(key, { selection, bound: inheritedBinding })
    const allowed = agentTools(program.tools, catalog)
    if (program.input !== undefined) workflowContract(program.input, contracts)
    validateWorkflowOutput(program, contracts)
    let access = inherited
    function* visitHook(hookName: string): Resolve<void> {
      for (const owner of scope) {
        const policy = yield* resolve(owner)
        if (policies.includes(owner) && policy.steps.length) throw new Error(`Expected a hooks-only definition for ${owner}`)
        if (Object.hasOwn(policy.hooks ?? {}, hookName)) yield* visit(owner, scope, { hook: hookName, inherited: access })
      }
    }
    function* visitOperation(operation: string): Resolve<void> {
      for (const binding of catalog.hooks?.get(operation) ?? []) yield* visitHook(binding)
    }
    const steps: Instruction[] = hook ? (program.hooks?.[hook] ?? []) : program.steps
    const modelLoops: { end: number; selection: Selection<string> }[] = []
    let pollEnd = inherited === 'polling' ? steps.length : 0
    let readonlyEnd = inherited === 'readonly' || program.permissions?.includes('readonly') ? steps.length : 0
    for (const [index, step] of steps.entries()) {
      location = `${key}: Line ${step.line}`
      if (step.op !== 'next' && step.permissions?.includes('readonly'))
        readonlyEnd = Math.max(readonlyEnd, 'end' in step ? step.end : index + 1)
      access = index < pollEnd ? 'polling' : index < readonlyEnd ? 'readonly' : 'writable'
      if (access === 'polling' && catalog.canPoll && !catalog.canPoll(step))
        throw new Error(`Move ${step.op} outside waitUntil. Use repeatable reads and scripts inside it.`)
      if (step.op === 'waitUntil') pollEnd = Math.max(pollEnd, step.end)
      const issue = catalog.checkStep?.(step, program, event, access !== 'writable')
      if (issue) throw new Error(issue)
      if (modelLoops.at(-1)?.end === index) modelLoops.pop()
      const loop = modelLoops.at(-1)
      const active = loop?.selection ?? selection
      switch (step.op) {
        case 'each':
          if (isModelSource(step.each)) {
            const { models } = step.each
            if (!catalog.modelTiers?.has(models)) throw new Error(`This host does not support model iteration for tier "${models}".`)
            modelLoops.push({ end: step.end - 1, selection: applySelection(active, { model: models }) })
          }
          break
        case 'call': {
          const bound = (!!loop || inheritedBinding) && step.model === undefined
          const override = bound ? applySelection(active, step) : step
          const target = catalog.native?.get(step.call)
          if (target !== undefined) {
            if (target || override.model !== undefined || override.effort !== undefined) checkModel(override)
            if (target) specialists.set(step.call, target)
            yield* visitOperation(step.call)
          } else {
            yield* visit(step.call, scope, { event, inherited: access, override, bound })
            const input = pinned.get(step.call)?.input
            if (input !== undefined && !workflowContract(input, contracts, true).safeParse(callInput(input, step.input)).success)
              throw new Error(`Invalid input for ${step.call}`)
          }
          break
        }
        case 'tool':
          if (!catalog.tools?.has(step.tool)) throw new Error(`Unknown tool ${step.tool}`)
          yield* visitOperation(step.tool)
          break
        case 'prompt':
          for (const skill of step.skills ?? program.skills ?? []) {
            if (!catalog.skills?.has(skill)) throw new Error(`Unknown skill ${skill}`)
          }
          checkModel(applySelection(active, step))
          for (const tool of promptAgentTools(step, allowed, catalog)) yield* visitOperation(tool)
          if (step.output !== undefined) workflowContract(step.output, contracts)
          break
        case 'hook':
          yield* visitHook(step.hook)
          break
      }
    }
    checked.add(scopeKey)
    stack.delete(key)
    location = caller
  }

  try {
    yield* visit(entry, policies)
    return ok({
      entry,
      programs: Object.fromEntries(pinned),
      ...(specialists.size && { specialists: Object.fromEntries(specialists) }),
      policies: policies.filter((name) => pinned.has(name)),
    })
  } catch (error) {
    return err(`${location}: ${error instanceof Error ? error.message : String(error)}`)
  }
}
