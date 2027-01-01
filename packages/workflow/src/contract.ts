import { z } from 'zod'
import { expression, literalString, type Value } from './program.js'

export type NamedContracts = ReadonlyMap<string, z.ZodType>

function scalar(name: string, named: NamedContracts, alternative: boolean, template: boolean): z.ZodType {
  if (name.endsWith('[]')) return z.array(workflowContract(name.slice(0, -2), named, template))
  switch (name) {
    case 'string':
      return z.string()
    case 'boolean':
      return z.boolean()
    case 'number':
      return z.number()
    case 'null':
      return z.null()
  }
  const schema = named.get(name)
  // An opaque domain schema can only inspect the full value once all fields resolve.
  if (schema) return template ? z.union([z.custom(hasExpression), z.preprocess(unescapeLiterals, schema)]) : schema
  if (alternative && /^[a-z][\w-]*$/.test(name)) return z.literal(name)
  throw new Error(`Unknown workflow contract: ${name}`)
}

// Use the same schemas for validating a call and constraining a model response.
export function workflowContract(contract: Value, named: NamedContracts, template = false): z.ZodType {
  const schema = buildContract(contract, named, template)
  return template ? z.union([expression, schema]) : schema
}

// A named schema sees the entire resolved value, including nested escaped strings.
function unescapeLiterals(value: unknown): unknown {
  if (typeof value === 'string') return literalString(value)
  if (Array.isArray(value)) return value.map(unescapeLiterals)
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, unescapeLiterals(child)]))
  return value
}

function hasExpression(value: unknown): boolean {
  if (value && typeof value === 'object') return Object.values(value).some(hasExpression)
  return typeof value === 'string' && expression.safeParse(value).success
}

function buildContract(contract: Value, named: NamedContracts, template: boolean): z.ZodType {
  if (typeof contract === 'string') {
    const names = contract.split('|').map((name) => name.trim())
    if (names.length === 1) return scalar(names[0], named, false, template)
    return z.union(names.map((name) => scalar(name, named, true, template)))
  }
  if (Array.isArray(contract)) {
    if (contract.length !== 1) throw new Error('A list contract must have one element schema')
    return z.array(workflowContract(contract[0], named, template))
  }
  if (!contract || typeof contract !== 'object') throw new Error('Expected a workflow contract')
  const fields = new Map<string, z.ZodType>()
  for (const [key, value] of Object.entries(contract)) {
    const optional = key.endsWith('?')
    const name = optional ? key.slice(0, -1) : key
    if (!name || fields.has(name) || name === '__proto__') throw new Error(`Invalid or duplicate contract field: ${key}`)
    const field = workflowContract(value, named, template)
    fields.set(name, optional ? field.optional() : field)
  }
  return z.strictObject(Object.fromEntries(fields))
}

export function callInput(contract: Value | undefined, input: Value | undefined): Value {
  // No argument is convenient for a contract consisting of optional fields.
  if (input == null && contract && typeof contract === 'object' && !Array.isArray(contract)) return {}
  return input ?? null
}
