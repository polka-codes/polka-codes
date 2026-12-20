import { z } from 'zod'

/**
 * Memory configuration schema
 * Controls the persistent memory store feature
 */
export const memoryConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    type: z.enum(['sqlite', 'memory']).default('sqlite'),
    path: z.string().default('~/.config/polkacodes/memory/memory.sqlite'),
  })
  .strict()

export type MemoryConfig = z.infer<typeof memoryConfigSchema>
export const DEFAULT_MEMORY_CONFIG = memoryConfigSchema.parse({})

/**
 * Resolve home directory in path
 * Supports both Unix (HOME) and Windows (USERPROFILE) environments
 */
export function resolveHomePath(path: string): string {
  if (path.startsWith('~')) {
    const home = process.env.HOME || process.env.USERPROFILE || '.'
    if (home === '.') {
      throw new Error('Cannot resolve home directory: HOME and USERPROFILE environment variables are not set')
    }
    return `${home}${path.slice(1)}`
  }
  return path
}
