import { parse } from 'acorn'
import findGlobals from 'acorn-globals'
import { isNode, LineCounter, parseDocument } from 'yaml'
import { z } from 'zod'
import { definitionSchema, type Instruction, literalString, type Program, qualifiedName, type SourceStep, stepSchema } from './program.js'
import { err, ok, type Result } from './result.js'

const reserved = new Set(['input', 'state', 'item', 'index', 'hook', '__proto__'])
const simpleReference = /^\$(?:[A-Za-z_]\w*)?(?:\.[A-Za-z_]\w*)*$/
const operations = stepSchema.options.map((schema) => schema.shape.op.value)

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseStep(raw: unknown): SourceStep {
  if (typeof raw === 'string') return stepSchema.parse({ op: 'call', call: raw })
  if (!isRecord(raw) || 'op' in raw || 'call' in raw) throw new Error('Expected a step or qualified workflow name')
  const target = Object.keys(raw).find((key) => qualifiedName.test(key))
  if (target) {
    const { [target]: input, ...options } = raw
    if ('input' in options) throw new Error('Supply call input under the workflow name')
    return stepSchema.parse({ op: 'call', call: target, input, ...options })
  }
  const op = operations.find((key) => Object.hasOwn(raw, key))
  if (!op) throw new Error('Expected a step operation or qualified workflow name')
  return stepSchema.parse({ op, ...raw })
}

function javascriptBindings(code: string, script: boolean, checkState: (key: string) => void) {
  const parsed = parse(script ? `async function script(){\n${code}\n}` : `(\n${code}\n)`, {
    ecmaVersion: 'latest',
    sourceType: 'module',
  })
  if (parsed.body.length !== 1 || parsed.body[0].type !== (script ? 'FunctionDeclaration' : 'ExpressionStatement'))
    throw new Error('Expected a single JavaScript expression or script body')
  const globals = findGlobals(parsed).filter(({ name }) => name.startsWith('$'))
  for (const node of globals.find(({ name }) => name === '$state')?.nodes ?? []) {
    const parent = node.parents.at(-2)
    if (parent?.type !== 'MemberExpression' || parent.object !== node) continue
    const key = parent.property
    if (!parent.computed && key.type === 'Identifier') checkState(key.name)
    if (key.type === 'Literal' && typeof key.value === 'string') checkState(key.value)
  }
  return globals.map(({ name }) => name)
}

type Path = (string | number)[]

/** Compile source data only. Resolving workflow targets and admitting tools require the caller's catalog. */
export function compileWorkflow(source: string): Result<Program> {
  let line = 1
  try {
    const lineCounter = new LineCounter()
    const doc = parseDocument(source, { lineCounter, stringKeys: true })
    const problem = doc.errors[0] ?? doc.warnings[0]
    if (problem) return err(problem.message)
    function lineAt(path: Path) {
      const node = doc.getIn(path, true)
      return isNode(node) && node.range ? lineCounter.linePos(node.range[0]).line : 1
    }
    const parsed = definitionSchema.safeParse(doc.toJS({ maxAliasCount: 0 }))
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      const field = issue.code === 'unrecognized_keys' ? issue.keys[0] : issue.path[0]
      if (typeof field === 'string') line = lineAt([field])
      throw parsed.error
    }
    const { steps, hooks, prompt, ...definition } = parsed.data
    const bindings = new Map<string, string[]>()
    const root = new Set(['$', '$input', '$state'])

    function checkState(field: string) {
      if (!Object.hasOwn(definition.state ?? {}, field)) throw new Error(`Undeclared state field ${field}`)
    }

    function check(value: unknown, visible: Set<string>, script = false): void {
      if (value && typeof value === 'object') {
        for (const child of Object.values(value)) check(child, visible)
        return
      }
      if (typeof value !== 'string' || (!script && literalString(value) !== undefined)) return
      let names: string[]
      if (!script && simpleReference.test(value)) {
        const [name, field] = value.split('.')
        if (name === '$state' && field) checkState(field)
        names = [name]
      } else {
        names = javascriptBindings(value, script, checkState)
        bindings.set(value, names)
      }
      for (const name of names) if (!visible.has(name)) throw new Error(`Unknown reference ${name}`)
    }

    function compileBlock(values: unknown[], path: Path, visible: Set<string>, code: Instruction[]) {
      const local = new Set<string>()
      for (const [index, raw] of values.entries()) {
        const location = [...path, index]
        line = lineAt(location)
        const step = parseStep(raw)
        if (step.id && (reserved.has(step.id) || local.has(step.id))) throw new Error(`Duplicate or reserved id ${step.id}`)
        check(step.if, visible)
        const nested = new Set(visible)
        if (step.op === 'each') {
          nested.add('$item')
          nested.add('$index')
        }
        check(step.label, nested)
        if ('model' in step) check(step.model, visible)
        if ('input' in step) check(step.input, visible)
        if ('context' in step) check(step.context, visible)
        if (step.op === 'set') {
          for (const field of Object.keys(step.set)) checkState(field)
          check(step.set, visible)
        }
        if (step.op === 'script') check(step.script, visible, true)
        if (step.op === 'await') check(step.await, visible)
        if (step.op === 'approve') check(step.approve, visible)
        if (step.op === 'ask') check(step.ask, visible)
        if (step.op === 'confirm') check(step.confirm, visible)
        if (step.op === 'pause') check(step.pause, visible)
        if (step.op === 'each') check(step.each, visible)
        if (step.op === 'while') check(step.while, visible)
        if (
          ((step.op === 'while' && step.while === true) || (step.op === 'repeat' && step.until === false)) &&
          step.maxIterations === undefined
        )
          throw new Error('Supply maxIterations for an unconditional loop or use a condition that can finish.')

        if ('do' in step || step.op === 'repeat') {
          const start = code.length
          const openingLine = line
          const { repeat, do: body, ...head } = { repeat: undefined, do: undefined, ...step }
          const loop = { ...head, line, end: 0 }
          code.push(loop)
          compileBlock(repeat ?? body, [...location, repeat ? 'repeat' : 'do'], nested, code)
          line = openingLine
          if (step.op === 'repeat') check(step.until, nested)
          if (step.op === 'waitUntil') check(step.waitUntil, nested)
          code.push({ op: 'next', start, line })
          loop.end = code.length
        } else code.push({ ...step, line })
        if (step.id) {
          local.add(step.id)
          visible.add(`$${step.id}`)
        }
      }
    }
    line = lineAt(['state'])
    check(definition.state, new Set(['$', '$input']))
    line = lineAt(['model'])
    check(definition.model, root)
    const code: Instruction[] = []
    if (steps) compileBlock(steps, ['steps'], root, code)
    else if (prompt) code.push({ op: 'prompt', prompt, line: lineAt(['prompt']) })
    line = lineAt(['return'])
    check(definition.return, root)
    const handlers = Object.entries(hooks ?? {}).map(([name, body]) => {
      const instructions: Instruction[] = []
      compileBlock(body, ['hooks', name], new Set(['$', '$input', '$state', '$hook']), instructions)
      return [name, instructions] as const
    })
    return ok({
      ...definition,
      ...(steps && prompt && { prompt }),
      steps: code,
      ...(handlers.length && { hooks: Object.fromEntries(handlers) }),
      bindings: Object.fromEntries(bindings),
    })
  } catch (error) {
    const message = error instanceof z.ZodError ? z.prettifyError(error) : error instanceof Error ? error.message : String(error)
    return err(`Line ${line}: ${message}`)
  }
}
