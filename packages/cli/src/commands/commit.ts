import { Command } from 'commander'
import { runWorkflow } from '../runWorkflow'
import { getBaseWorkflowOptions } from '../utils/command'
import { commitWorkflow } from '../workflows/commit.workflow'

export const commitCommand = new Command('commit')
  .description('Create a commit with AI-generated message')
  .option('-a, --all', 'Stage all files before committing')
  .argument('[message]', 'Optional context for the commit message generation')
  .action(async (message, localOptions, command: Command) => {
    const workflowOpts = getBaseWorkflowOptions(command)
    const result = await runWorkflow(
      commitWorkflow,
      { all: localOptions.all, context: message, files: workflowOpts.file },
      { commandName: 'commit', context: workflowOpts, logger: workflowOpts.logger, errorResult: 'structured' },
    )
    if (result && typeof result !== 'string' && result.errorType !== 'user_cancelled') command.error(result.reason)
  })
