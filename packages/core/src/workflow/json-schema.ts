import { z } from 'zod'

/**
 * JSON Schema type to Zod type mapping
 */
type JsonSchemaType = 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array' | 'null'

/**
 * JSON Schema enum values - can be string, number, or boolean
 */
type JsonSchemaEnum = (string | number | boolean)[]

export interface JsonSchema {
  type?: JsonSchemaType | JsonSchemaType[]
  enum?: JsonSchemaEnum
  properties?: Record<string, JsonSchema>
  required?: string[]
  items?: JsonSchema
  additionalProperties?: boolean | JsonSchema
  description?: string
  [key: string]: unknown // Allow additional JSON Schema fields
}

/**
 * Convert a JSON Schema to a Zod schema
 * Supports a subset of JSON SchemaDraft 7
 *
 * This is exported to allow reuse in other parts of the codebase that need to
 * convert JSON schemas to Zod schemas (e.g., MCP server tool schema conversion).
 */
export function convertJsonSchemaToZod(schema: JsonSchema): z.ZodTypeAny {
  const converted = convertJsonSchema(schema)
  return schema.description ? converted.describe(schema.description) : converted
}

function convertJsonSchema(schema: JsonSchema): z.ZodTypeAny {
  // Handle enum types
  if (schema.enum) {
    // JSON Schema enums can contain strings, numbers, or booleans
    // For non-string or mixed enums, use z.union with z.literal
    // For string-only enums, use z.enum for better performance
    const enumValues = schema.enum

    // Handle empty enum - no valid values
    if (enumValues.length === 0) {
      return z.never()
    }

    // Check if all values are strings
    if (enumValues.every((v) => typeof v === 'string')) {
      return z.enum(enumValues as [string, ...string[]])
    }

    // Mixed or non-string enums: use z.union with z.literal
    const literals = enumValues.map((value) => z.literal(value))
    if (literals.length === 1) {
      return literals[0]
    }
    return z.union([literals[0], literals[1], ...literals.slice(2)])
  }

  // Handle union types (for example, type: ["string", "null"])
  if (Array.isArray(schema.type)) {
    const variants = schema.type.map((type) => convertJsonSchemaToZod({ ...schema, type }))
    if (variants.length === 0) {
      return z.never()
    }
    if (variants.length === 1) {
      return variants[0]
    }
    return z.union([variants[0], variants[1], ...variants.slice(2)])
  }

  const type = schema.type ?? (schema.properties ? 'object' : undefined)

  switch (type) {
    case 'string':
      return z.string()
    case 'number':
      return z.number()
    case 'integer':
      return z.number().int()
    case 'boolean':
      return z.boolean()
    case 'null':
      return z.null()
    case 'object': {
      const shape: Record<string, z.ZodTypeAny> = {}

      // Convert properties
      if (schema.properties) {
        for (const [propName, propSchema] of Object.entries(schema.properties)) {
          const propZod = convertJsonSchemaToZod(propSchema)
          // Check if property is required
          const isRequired = schema.required?.includes(propName)
          shape[propName] = isRequired ? propZod : propZod.optional()
        }
      }

      // Handle additionalProperties
      if (typeof schema.additionalProperties === 'object') {
        return z.object(shape).catchall(convertJsonSchemaToZod(schema.additionalProperties))
      }

      if (schema.additionalProperties === false) {
        return z.object(shape).strict()
      }

      // JSON Schema allows additional properties by default.
      return z.object(shape).passthrough()
    }
    case 'array': {
      if (!schema.items) {
        return z.array(z.unknown())
      }
      const itemSchema = convertJsonSchemaToZod(schema.items)
      return z.array(itemSchema)
    }
    default:
      return z.unknown()
  }
}
