import type { Value, WorkflowBundle } from '@polka-codes/workflow'
import { type Expression, parseExpressionAt } from 'acorn'

type Read = (bindings: Record<string, Value>) => Value | undefined

const numericOperators = new Map<string, (a: number, b: number) => number | boolean>([
  ['+', (a, b) => a + b],
  ['-', (a, b) => a - b],
  ['>', (a, b) => a > b],
  ['<', (a, b) => a < b],
  ['>=', (a, b) => a >= b],
  ['<=', (a, b) => a <= b],
])

// The shared compiler checks syntax and bindings. Interpret only data operations
// here. Calls, assignments and prototype lookup never reach a JavaScript engine.
function reader(node: Expression): Read {
  if (node.type === 'Identifier' && node.name.startsWith('$')) return (bindings) => bindings[node.name]
  if (node.type === 'Literal') {
    const value = node.value
    if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return () => value
  }
  if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier' && node.object.type !== 'Super') {
    const read = reader(node.object)
    const key = node.property.name
    return (bindings) => {
      const obj = read(bindings)
      if (obj == null) throw new Error(`Cannot read ${key} from ${obj}`)
      if (key === 'length' && (typeof obj === 'string' || Array.isArray(obj))) return obj.length
      if (typeof obj === 'object' && !Array.isArray(obj) && Object.hasOwn(obj, key)) return obj[key]
      return undefined
    }
  }
  if (node.type === 'UnaryExpression' && node.operator === '!') {
    const read = reader(node.argument)
    return (bindings) => !read(bindings)
  }
  if ((node.type === 'LogicalExpression' || node.type === 'BinaryExpression') && node.left.type !== 'PrivateIdentifier') {
    const left = reader(node.left)
    const right = reader(node.right)
    const op = node.operator
    switch (op) {
      case '&&':
        return (bindings) => left(bindings) && right(bindings)
      case '||':
        return (bindings) => left(bindings) || right(bindings)
      case '??':
        return (bindings) => left(bindings) ?? right(bindings)
      case '===':
        return (bindings) => left(bindings) === right(bindings)
      case '!==':
        return (bindings) => left(bindings) !== right(bindings)
    }
    const apply = numericOperators.get(op)
    if (apply)
      return (bindings) => {
        const a = left(bindings)
        const b = right(bindings)
        if (typeof a !== 'number' || typeof b !== 'number') throw new Error(`Expected numbers for ${op}`)
        return apply(a, b)
      }
  }
  throw new Error(`Unsupported CLI expression (${node.type}). Use property reads, comparisons, logic or numeric addition and subtraction.`)
}

function compileExpression(source: string) {
  const read = reader(parseExpressionAt(source, 0, { ecmaVersion: 'latest' }))
  return (bindings: Record<string, Value>) => {
    const value = read(bindings)
    if (value === undefined || (typeof value === 'number' && !Number.isFinite(value))) throw new Error(`Invalid result for ${source}`)
    return value
  }
}

export function compileExpressions(bundle: WorkflowBundle) {
  const expressions = new Map<string, ReturnType<typeof compileExpression>>()
  for (const program of Object.values(bundle.programs)) {
    for (const source of Object.keys(program.bindings)) {
      if (expressions.has(source)) continue
      try {
        expressions.set(source, compileExpression(source))
      } catch (cause) {
        throw new Error(`${program.name}: ${source}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
      }
    }
  }
  return expressions
}
