/**
 * Safely evaluate a condition expression with access to input and state
 *
 * Security: When allowUnsafeCodeExecution is false (default), only supports:
 * - Property access: input.foo, state.bar
 * - Comparisons: ==, !=, ===, !==, <, >, <=, >=
 * - Logical operators: &&, ||, !
 * - Parentheses for grouping
 * - Literals: strings, numbers, booleans, null
 *
 * When allowUnsafeCodeExecution is true, arbitrary JavaScript is executed.
 * WARNING: Only set to true for trusted workflow definitions!
 */
export function evaluateCondition(
  condition: string,
  input: Record<string, unknown>,
  state: Record<string, unknown>,
  // SECURITY: Default must remain false for safe evaluation of untrusted workflows
  // Only set to true for trusted, vetted workflow definitions
  allowUnsafeCodeExecution = false,
  logger?: { warn: (message: string) => void },
): boolean {
  if (allowUnsafeCodeExecution) {
    // SECURITY WARNING: Unsafe code execution allows arbitrary JavaScript execution
    // This should only be used for trusted, vetted workflow definitions
    if (logger) {
      logger.warn(
        `[SECURITY] Executing unsafe code evaluation for condition: ${condition}. This allows arbitrary JavaScript execution and should only be used for trusted workflows.`,
      )
    }

    // Unsafe mode: use new Function for full JavaScript support
    const functionBody = `
      try {
        return ${condition};
      } catch (error) {
        throw new Error('Condition evaluation failed: ' + (error instanceof Error ? error.message : String(error)));
      }
    `

    try {
      const fn = new Function('input', 'state', functionBody)
      const result = fn(input, state)
      return Boolean(result)
    } catch (error) {
      throw new Error(`Failed to evaluate condition: ${condition}. Error: ${error instanceof Error ? error.message : String(error)}`)
    }
  } else {
    // Safe mode: use a simple, restricted evaluator
    return evaluateConditionSafe(condition, input, state)
  }
}

/**
 * Safe condition evaluator that supports a restricted subset of JavaScript
 * Prevents code injection by not using eval or new Function
 *
 * Operator precedence (from lowest to highest):
 * 1. || (logical OR)
 * 2. && (logical AND)
 * 3. ===, !==, ==, !=, >=, <=, >, < (comparisons)
 * 4. ! (negation)
 * 5. (...) (parentheses - highest precedence, evaluated first)
 */
function evaluateConditionSafe(condition: string, input: Record<string, unknown>, state: Record<string, unknown>): boolean {
  condition = condition.trim()
  if (condition === 'true') return true
  if (condition === 'false') return false

  const or = findTopLevelToken(condition, '||')
  if (or !== -1) {
    return evaluateConditionSafe(condition.slice(0, or), input, state) || evaluateConditionSafe(condition.slice(or + 2), input, state)
  }

  const and = findTopLevelToken(condition, '&&')
  if (and !== -1) {
    return evaluateConditionSafe(condition.slice(0, and), input, state) && evaluateConditionSafe(condition.slice(and + 2), input, state)
  }

  for (const op of ['===', '!==', '==', '!=', '>=', '<=', '>', '<']) {
    const index = findTopLevelToken(condition, op)
    if (index !== -1) {
      const left = evaluateValue(condition.slice(0, index), input, state)
      const right = evaluateValue(condition.slice(index + op.length), input, state)
      return compareValues(left, right, op)
    }
  }

  if (condition.startsWith('!')) return !evaluateConditionSafe(condition.slice(1), input, state)

  // Only strip parentheses if the first opening parenthesis closes at the end.
  if (condition.startsWith('(') && findTopLevelToken(condition, ')') === condition.length - 1) {
    return evaluateConditionSafe(condition.slice(1, -1), input, state)
  }

  return Boolean(evaluateValue(condition, input, state))
}

function findTopLevelToken(expr: string, token: string): number {
  let depth = 0
  let quote = ''
  for (let i = 0; i < expr.length; i++) {
    const char = expr[i]
    if (char === '\\') {
      i++
      continue
    }
    if (quote) {
      if (char === quote) quote = ''
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '(') depth++
    if (char === ')') depth--
    if (depth === 0 && expr.startsWith(token, i)) return i
  }
  return -1
}

/**
 * Evaluate a simple value (property access or literal)
 */
function evaluateValue(expr: string, input: Record<string, unknown>, state: Record<string, unknown>): unknown {
  expr = expr.trim()

  // String literals (with proper handling of escaped quotes)
  // Use stricter check - ensure entire expression is a quoted string
  const stringMatch = expr.match(/^(["'])(?:(?=(\\?))\2.)*?\1$/)
  if (stringMatch) {
    const quote = stringMatch[1]
    if (quote === '"') {
      // Use JSON.parse for double-quoted strings (handles all JSON escape sequences correctly)
      try {
        return JSON.parse(expr)
      } catch (error) {
        throw new Error(`Invalid string literal: "${expr}". Error: ${error instanceof Error ? error.message : String(error)}`)
      }
    } else {
      // Single-quoted strings: convert to double-quoted and use JSON.parse
      // Need to handle both \' and \" escape sequences
      let inner = expr.slice(1, -1)
      // Replace \' with ' (unescape single quotes)
      inner = inner.replace(/\\'/g, "'")
      // Replace \" with " (unescape double quotes)
      inner = inner.replace(/\\"/g, '"')
      // Now escape any double quotes and backslashes for JSON
      const converted = `"${inner.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
      try {
        return JSON.parse(converted)
      } catch (error) {
        throw new Error(`Invalid string literal: "${expr}". Error: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  // Number literals (more permissive regex)
  if (/^-?\d*\.?\d+(?:[eE][+-]?\d+)?$/.test(expr)) {
    return Number.parseFloat(expr)
  }

  // Boolean literals
  if (expr === 'true') return true
  if (expr === 'false') return false
  if (expr === 'null') return null

  // Property access: input.foo or state.bar.baz
  if (expr.startsWith('input.')) {
    return getNestedProperty(input, expr.slice(6))
  }
  if (expr.startsWith('state.')) {
    return getNestedProperty(state, expr.slice(6))
  }

  // If we get here, the expression is not recognized
  throw new Error(
    `Unrecognized expression in condition: "${expr}". Valid expressions are: string literals, numbers, boolean literals, null, or property access like "input.foo" or "state.bar"`,
  )
}

/**
 * Get nested property from object
 */
function getNestedProperty(obj: Record<string, unknown>, path: string): unknown {
  const parts = path.split('.')
  let current: unknown = obj
  for (const part of parts) {
    if (current == null) return undefined
    if (typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

function isRelationalOperand(value: unknown): value is string | number | boolean | null {
  return value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
}

function looselyEqual(left: unknown, right: unknown): boolean {
  const leftCanCoerce = (typeof left === 'object' && left !== null) || typeof left === 'function'
  const rightCanCoerce = (typeof right === 'object' && right !== null) || typeof right === 'function'
  if (leftCanCoerce || rightCanCoerce) {
    return left === right
  }

  // biome-ignore lint/suspicious/noDoubleEquals: loose equality is part of the workflow expression syntax
  return left == right
}

function compareOrder(left: unknown, right: unknown): number | undefined {
  if (!isRelationalOperand(left) || !isRelationalOperand(right)) {
    return undefined
  }

  if (typeof left === 'string' && typeof right === 'string') {
    return left === right ? 0 : left < right ? -1 : 1
  }

  const numericLeft = Number(left)
  const numericRight = Number(right)
  if (Number.isNaN(numericLeft) || Number.isNaN(numericRight)) {
    return undefined
  }
  return numericLeft === numericRight ? 0 : numericLeft < numericRight ? -1 : 1
}

/** Compare values using the JavaScript operators supported by safe workflow conditions. */
function compareValues(left: unknown, right: unknown, op: string): boolean {
  switch (op) {
    case '===':
      return left === right
    case '!==':
      return left !== right
    case '==':
      return looselyEqual(left, right)
    case '!=':
      return !looselyEqual(left, right)
  }

  const order = compareOrder(left, right)
  if (order === undefined) {
    return false
  }

  switch (op) {
    case '>=':
      return order >= 0
    case '<=':
      return order <= 0
    case '>':
      return order > 0
    case '<':
      return order < 0
  }

  throw new Error(`Unknown comparison operator: ${op}`)
}
