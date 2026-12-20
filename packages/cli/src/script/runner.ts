import { existsSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createErrorClass, type Logger } from '@polka-codes/core'

export interface ScriptContext {
  logger: Logger
  projectRoot: string
  [key: string]: unknown
}

export const ScriptValidationError = createErrorClass(
  'ScriptValidationError',
  ([message]: [string]) => `Script validation failed: ${message}`,
)

export const ScriptTimeoutError = createErrorClass(
  'ScriptTimeoutError',
  ([scriptPath, timeout]: [string, number]) => `Script execution timeout: ${scriptPath} exceeded ${timeout}ms`,
)

const ScriptExecutionError = createErrorClass(
  'ScriptExecutionError',
  ([scriptPath]: [string, Error]) => `Script execution failed: ${scriptPath}`,
)

function resolveScriptPath(scriptPath: string, projectRoot: string): string {
  const absolutePath = resolve(projectRoot, scriptPath)
  const relativePath = relative(projectRoot, absolutePath)
  if (relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    throw new ScriptValidationError(`Script path '${scriptPath}' is outside project directory`)
  }
  if (!existsSync(absolutePath)) {
    throw new ScriptValidationError(`Script file not found: ${scriptPath}`)
  }
  if (!['.ts', '.js', '.mjs', '.cjs'].some((ext) => absolutePath.endsWith(ext))) {
    throw new ScriptValidationError(`Script must be a .ts, .js, .mjs, or .cjs file: ${scriptPath}`)
  }
  return absolutePath
}

export async function runScriptFile(scriptPath: string, args: string[], context: ScriptContext, timeout = 300_000): Promise<unknown> {
  const { logger, projectRoot } = context
  const absolutePath = resolveScriptPath(scriptPath, projectRoot)
  logger.debug(`Executing script: ${scriptPath}`)
  logger.debug(`Arguments: ${args.join(' ')}`)
  logger.debug(`Timeout: ${timeout}ms`)

  async function invokeScript(): Promise<unknown> {
    // Reload the entry point for each CLI invocation. Unique URLs stay cached for the life of the process.
    const module: { main?: unknown } = await import(`${pathToFileURL(absolutePath).href}?t=${Date.now()}`)
    if (typeof module.main !== 'function') {
      throw new ScriptExecutionError(scriptPath, new Error("Script must export a 'main(args: string[], context: ScriptContext)' function"))
    }
    return module.main(args, context)
  }

  // The deadline covers loading and running the script. It cannot interrupt synchronous work.
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ScriptTimeoutError(scriptPath, timeout)), timeout)
  })
  try {
    const result = await Promise.race([invokeScript(), deadline])
    logger.debug(`Script completed successfully: ${scriptPath}`)
    return result
  } finally {
    clearTimeout(timer)
  }
}
