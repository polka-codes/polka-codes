import { Command } from 'commander'
import { getBaseWorkflowOptions } from '../utils/command'
import { runWorkflowFile } from '../workflows/dynamic-file'

export const workflowCommand = new Command('workflow')
  .description('Run custom workflows.')
  .argument('[task]', 'The task input for the workflow.')
  .option('-f, --file <path>', 'Path to the workflow file')
  .option('-w, --workflow <name>', 'The name of the workflow to run')
  .action(async (task: string | undefined, options: { file?: string; workflow?: string }, command: Command) => {
    const context = getBaseWorkflowOptions(command)
    // The root --file option collects values before Commander dispatches the subcommand.
    const [fileFromRoot, taskFromRoot, ...extra] = context.file ?? []
    const file = options.file ?? fileFromRoot
    if (!file) command.error("required option '-f, --file <path>' not specified")
    if (extra.length || (taskFromRoot !== undefined && task !== undefined)) command.error('Provide a single workflow task.')
    try {
      await runWorkflowFile(file, context, { task: task ?? taskFromRoot, name: options.workflow })
    } catch (error) {
      command.error(error instanceof Error ? error.message : String(error))
    }
  })
