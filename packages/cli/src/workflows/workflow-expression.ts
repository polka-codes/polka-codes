import type { Value } from '@polka-codes/workflow'
import { type Expression, parseExpressionAt } from 'acorn'

type Read = (bindings: Record<string, Value>) => Value | undefined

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
      if (key === 'length' && (typeof obj === 'string' || Array.isArray(obj))) return obj.length
      if (obj && typeof obj === 'object' && !Array.isArray(obj) && Object.hasOwn(obj, key)) return obj[key]
      return undefined
    }
  }
  if (node.type === 'UnaryExpression' && node.operator === '!') {
    const read = reader(node.argument)
    return (bindings) => !read(bindings)
  }
  if (node.type === 'LogicalExpression') {
    const left = reader(node.left)
    const right = reader(node.right)
    switch (node.operator) {
      case '&&':
        return (bindings) => left(bindings) && right(bindings)
      case '||':
        return (bindings) => left(bindings) || right(bindings)
      case '??':
        return (bindings) => left(bindings) ?? right(bindings)
    }
  }
  if (node.type === 'BinaryExpression' && node.left.type !== 'PrivateIdentifier') {
    const left = reader(node.left)
    const right = reader(node.right)
    const op = node.operator
    if (op === '===') return (bindings) => left(bindings) === right(bindings)
    if (op === '!==') return (bindings) => left(bindings) !== right(bindings)
    if (op === '+' || op === '-' || op === '<' || op === '>' || op === '<=' || op === '>=') {
      return (bindings) => {
        const a = left(bindings)
        const b = right(bindings)
        if (typeof a !== 'number' || typeof b !== 'number') throw new Error(`Expected numbers for ${op}`)
        switch (op) {
          case '+':
            return a + b
          case '-':
            return a - b
          case '>':
            return a > b
          case '<':
            return a < b
          case '>=':
            return a >= b
          case '<=':
            return a <= b
        }
      }
    }
  }
  throw new Error(`Unsupported CLI expression (${node.type}). Use property reads, comparisons, logic or numeric addition and subtraction.`)
}

export function compileExpression(source: string) {
  const read = reader(parseExpressionAt(source, 0, { ecmaVersion: 'latest' }))
  return (bindings: Record<string, Value>) => {
    const value = read(bindings)
    if (value === undefined || (typeof value === 'number' && !Number.isFinite(value))) throw new Error(`Invalid result for ${source}`)
    return value
  }
}
