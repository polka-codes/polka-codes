import { spawnSync } from 'node:child_process'
import type { Logger, ScriptConfig } from '@polka-codes/core'
import type { Command } from 'commander'
import type { CliOptions } from '../options'
import { runWorkflowFile } from '../workflows/dynamic-file'
import { runScriptFile, ScriptValidationError } from './runner'

function quoteShellArg(arg: string): string {
  if (process.platform === 'win32') {
    // Double backslashes before quotes and at the end of a quoted Windows argument.
    const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')
    return `"${escaped}"`
  }
  return `'${arg.replace(/'/g, "'\\''")}'`
}

export async function executeScript(
  command: Command,
  context: CliOptions & { logger: Logger },
  name: string,
  script: ScriptConfig,
  args: string[] = [],
): Promise<void> {
  function fail(exitCode: number, message?: string): never {
    command.error(message || `Script '${name}' failed with exit code ${exitCode}`)
  }

  if (typeof script === 'string' || 'command' in script) {
    const shell = typeof script === 'string' ? script : script.command
    const fullCommand = args.length ? `${shell} ${args.map(quoteShellArg).join(' ')}` : shell
    const { status, error } = spawnSync(fullCommand, { stdio: 'inherit', shell: true })
    if (status !== 0) fail(status ?? 1, error?.message)
    return
  }
  if ('workflow' in script) {
    await runWorkflowFile(script.workflow, context, { input: script.input, task: args.length ? args.join(' ') : undefined })
    return
  }

  const { logger } = context
  if (script.permissions) {
    logger.warn('Script permissions are currently advisory only. Scripts run with full process permissions.')
  }

  try {
    await runScriptFile(script.script, args, { logger, projectRoot: process.cwd() }, script.timeout)
  } catch (error) {
    const cause = error instanceof Error ? error : new Error(String(error))
    if (cause instanceof ScriptValidationError || cause.name === 'ScriptTimeoutError') throw cause

    logger.error(`Script execution failed: ${script.script}`)
    logger.error(cause.message)
    if (cause.stack) {
      logger.debug('Stack trace:')
      logger.debug(cause.stack)
    }
    logger.info('Run with --verbose for more details.')
    fail(1, cause.message)
  }
}
