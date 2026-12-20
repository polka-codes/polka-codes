import { describe, expect, it } from 'bun:test'
import { evaluateCondition } from './condition'

describe('workflow conditions', () => {
  it('rejects unsupported expressions when reached', () => {
    expect(() => evaluateCondition('false || invalid', {}, {})).toThrow('Unrecognized expression in condition')
  })

  it('distinguishes loose and strict equality', () => {
    expect(evaluateCondition('input.value == 1', { value: '1' }, {})).toBe(true)
    expect(evaluateCondition('input.value === 1', { value: '1' }, {})).toBe(false)
  })

  it('does not coerce objects during safe comparisons', () => {
    let coerced = false
    const value = {
      valueOf() {
        coerced = true
        return 1
      },
    }

    expect(evaluateCondition('input.value > 0', { value }, {})).toBe(false)
    expect(evaluateCondition('input.value == 1', { value }, {})).toBe(false)
    expect(coerced).toBe(false)
  })

  it('short-circuits missing values and respects logical precedence and grouping', () => {
    expect(evaluateCondition('input.missing && invalid', { value: 1 }, {})).toBe(false)
    expect(evaluateCondition('true || false && invalid', { value: 1 }, {})).toBe(true)
    expect(evaluateCondition('(true || false) && (input.value > 1)', { value: 1 }, {})).toBe(false)
  })

  it('ignores parentheses and operators inside quoted strings', () => {
    expect(evaluateCondition('((input.value === "a\\" ) || b") && true)', { value: 'a" ) || b' }, {})).toBe(true)
    expect(evaluateCondition("!(input.value === 'a && (b')", { value: 'a && (b' }, {})).toBe(false)
  })
})
