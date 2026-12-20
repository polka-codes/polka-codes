import type { Logger, ScriptConfig } from '@polka-codes/core'
import { Command } from 'commander'
import { readCliScripts } from '../options'
import { executeScript } from '../script/executor'
import { getBaseWorkflowOptions } from '../utils/command'

export const runCommand = new Command('run')
  .description('Run custom scripts')
  .argument('[script-name]', 'Name of the script to run')
  .argument('[args...]', 'Arguments to pass to the script after --')
  .option('--list', 'List all available scripts')
  .option('--args <args...>', 'Arguments to pass to the script')
  .action(async (scriptName: string | undefined, args: string[], options: { list?: boolean; args?: string[] }, command: Command) => {
    const workflowOptions = getBaseWorkflowOptions(command)
    const { logger } = workflowOptions
    const scripts = readCliScripts(workflowOptions)

    if (options.list || !scriptName) {
      listAvailableScripts(scripts, logger)
      return
    }

    const script = scripts.get(scriptName)
    if (script === undefined) {
      logger.error(`Error: Script '${scriptName}' not found`)
      listAvailableScripts(scripts, logger)
      process.exitCode = 1
      return
    }

    return executeScript(command, workflowOptions, scriptName, script, [...(options.args ?? []), ...args])
  })

function listAvailableScripts(scripts: ReadonlyMap<string, ScriptConfig>, logger: Logger) {
  if (!scripts.size) {
    logger.info('No custom scripts configured.')
    logger.info('Add scripts to your .polkacodes.yml:')
    logger.info('  scripts:')
    logger.info('    my-script:')
    logger.info('      script: ./scripts/my-script.ts')
    logger.info('      description: My custom automation')
    return
  }

  logger.info('Available scripts:')
  for (const [name, script] of scripts) {
    const description = typeof script === 'string' ? undefined : script.description
    logger.info(`  ${scriptIcon(script)} ${name}${description ? ` - ${description}` : ''}`)
  }
}

function scriptIcon(script: ScriptConfig): string {
  if (typeof script === 'string') return '📜'
  if ('command' in script) return '💻'
  if ('script' in script) return '⚡'
  return '🔄'
}
