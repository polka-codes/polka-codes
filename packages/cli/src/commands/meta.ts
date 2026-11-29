import { spawnSync } from 'node:child_process'
import type { Command } from 'commander'
import { readCliScripts } from '../options'
import { runWorkflow } from '../runWorkflow'
import { executeScript, ScriptExecutionFailedError } from '../script/executor'
import { getBaseWorkflowOptions } from '../utils/command'
import { getUserInput } from '../utils/userInput'
import { metaWorkflow } from '../workflows/meta.workflow'

export async function runMeta(task: string | undefined, command: Command) {
  const workflowOpts = getBaseWorkflowOptions(command)
  const { logger, json } = workflowOpts

  if (task === undefined && !workflowOpts.interactive) {
    command.error('Provide a task or command when using --yes.')
  }

  const input = (task ?? (await getUserInput('What do you want to work on?')))?.trim()
  if (!input) {
    logger.info('No input provided. Exiting.')
    return
  }

  if (!/\s/.test(input)) {
    const builtInCommands = command.commands.map((subcommand) => subcommand.name())
    if (builtInCommands.includes(input)) {
      const child = spawnSync(process.execPath, [process.argv[1], input], { stdio: 'inherit' })
      if (child.error) throw child.error
      process.exitCode = child.status ?? 1
      return
    }

    const scripts = readCliScripts(workflowOpts)
    const script = scripts && Object.hasOwn(scripts, input) ? scripts[input] : undefined
    if (script === undefined) {
      const names = [...builtInCommands, ...Object.keys(scripts ?? {})]
      command.error(`Unknown command '${input}'. Available commands: ${names.join(', ')}`)
    }
    try {
      await executeScript(script, input, { ...workflowOpts, baseDir: undefined })
    } catch (error) {
      if (!(error instanceof ScriptExecutionFailedError)) throw error
      command.error(error.message)
    }
    return
  }

  const result = await runWorkflow(
    metaWorkflow,
    { task: input, jsonMode: json === true, ...workflowOpts },
    { commandName: 'meta', context: workflowOpts, ...workflowOpts, errorResult: 'structured' },
  )
  if (!result.success && !('errorType' in result && result.errorType === 'user_cancelled')) process.exitCode = 1
  if (json) console.log(JSON.stringify(result, null, 2))
}
