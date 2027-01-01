import { Command } from 'commander'
import { getBaseWorkflowOptions } from '../utils/command'
import { runWorkflowFile } from '../workflows/dynamic-file'

export const workflowCommand = new Command('workflow')
  .description('Run a YAML workflow file.')
  .argument('[task]', 'Set input.task for this run.')
  .option('-f, --file <path>', 'Path to the workflow file')
  .action(async (task: string | undefined, options: { file?: string }, command: Command) => {
    const context = getBaseWorkflowOptions(command)
    // The root --file option collects values before Commander dispatches the subcommand.
    const [fileFromRoot, taskFromRoot, ...extra] = context.file ?? []
    const file = options.file ?? fileFromRoot
    if (!file) command.error("required option '-f, --file <path>' not specified")
    if (extra.length || (taskFromRoot !== undefined && task !== undefined)) command.error('Provide a single workflow task.')
    try {
      await runWorkflowFile(file, context, { task: task ?? taskFromRoot })
    } catch (error) {
      command.error(error instanceof Error ? error.message : String(error))
    }
  })
