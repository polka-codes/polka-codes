import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { buildStructuredOutputContract, buildStructuredOutputDeclaration } from './structured-output-contract'

describe('buildStructuredOutputContract', () => {
  test('renders object structure, descriptions, limits, and JSON instructions', () => {
    const schema = z.strictObject({
      mode: z.enum(['ready', 'blocked']),
      summary: z.string().min(1).describe('One concise supported summary.'),
      items: z.array(z.string()).max(3),
      nextStep: z.string().nullable(),
    })

    const contract = buildStructuredOutputContract(schema)

    expect(contract).toContain('type Output = {')
    expect(contract).toContain('mode: "ready" | "blocked"')
    expect(contract).toContain('summary: string')
    expect(contract).toContain('nextStep: string | null')
    expect(contract).toContain('One concise supported summary.')
    expect(contract).toContain('Maximum array length: 3.')
    expect(contract).toContain('<output_contract>')
    expect(contract).toContain('<output_instructions>')
    expect(contract).toContain('Return exactly one raw JSON value matching the contract')
    expect(contract).not.toContain('JSON Schema')
  })

  test('renders nested collections, records, tuples, and discriminated unions', () => {
    const schema = z.object({
      metadata: z.record(z.string(), z.number()),
      pair: z.tuple([z.string(), z.number()]),
      result: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('success'), value: z.string() }),
        z.object({ kind: z.literal('failure'), error: z.string() }),
      ]),
    })

    const contract = buildStructuredOutputContract(schema)

    expect(contract).toContain('metadata: Record<string, number>')
    expect(contract).toContain('pair: [string, number]')
    expect(contract).toContain('kind: "success"')
    expect(contract).toContain('kind: "failure"')
  })

  test('preserves tuple rest elements and intersection grouping', () => {
    const contract = buildStructuredOutputContract(
      z.object({
        values: z.tuple([z.string()], z.number()),
        choice: z.intersection(z.union([z.literal('a'), z.literal('b')]), z.union([z.literal('b'), z.literal('c')])),
      }),
    )

    expect(contract).toContain('values: [string, ...Array<number>]')
    expect(contract).toContain('choice: ("a" | "b") & ("b" | "c")')
  })

  test('preserves optional tuple elements, finite record keys, and constraints on additional fields', () => {
    const keys = z.enum(['left', 'right'])
    const declaration = buildStructuredOutputDeclaration(
      z.object({
        pair: z.tuple([z.string(), z.union([z.number(), z.boolean()]).optional()]),
        complete: z.record(keys, z.number()),
        partial: z.partialRecord(keys, z.number()),
        labeled: z.object({ label: z.string() }).catchall(z.number()),
        absent: z.never().optional(),
        code: z.string().regex(/^abc/).describe('Reference code.'),
      }),
    )
    expect(declaration).toContain('pair: [string, (number | boolean)?]')
    expect(declaration).toContain('complete: Record<"left" | "right", number>')
    expect(declaration).toContain('partial: Partial<Record<"left" | "right", number>>')
    expect(declaration).toContain('Values for additional keys must match: number')
    expect(declaration).toContain('absent?: never')
    expect(declaration).toContain('Reference code. Matches pattern "^abc".')
  })

  test('renders input types for transforms and preserves unsupported descriptions', () => {
    const schema = z.object({
      length: z.string().transform((value) => value.length),
      generatedAt: z.coerce.date().describe('ISO timestamp'),
    })

    const contract = buildStructuredOutputContract(schema)

    expect(contract).toContain('length: string')
    expect(contract).toContain('generatedAt: unknown')
    expect(contract).toContain('ISO timestamp')
  })

  test('is deterministic for broad schemas', () => {
    const schema = z.any()

    expect(buildStructuredOutputContract(schema)).toBe(buildStructuredOutputContract(schema))
    expect(buildStructuredOutputContract(schema)).toContain('type Output = unknown')
  })

  test('renders recursive root references using the generated output name', () => {
    const node = z.object({
      value: z.string(),
      get children() {
        return z.array(node)
      },
    })

    const contract = buildStructuredOutputContract(node)

    expect(contract).toContain('children: Array<Output>')
    expect(contract).not.toContain('Array<#>')
  })

  test('renders a standalone declaration with descriptions and recursive definitions', () => {
    const node = z.object({
      value: z.string().describe('Node label.'),
      get children() {
        return z.array(node)
      },
    })

    const schema = z.object({ tree: node }).describe('A labeled tree.')
    const declaration = buildStructuredOutputDeclaration(schema)
    const contract = buildStructuredOutputContract(schema)

    expect(declaration).toStartWith('// A labeled tree.\ntype Output = {')
    expect(declaration).toContain('tree: Definition1')
    expect(declaration).toContain('type Definition1 = {\n  // Node label.\n  value: string')
    expect(declaration).toContain('children: Array<Definition1>')
    expect(contract.split('```')[1]).toBe(`typescript\n${declaration}\n`)
  })
})
