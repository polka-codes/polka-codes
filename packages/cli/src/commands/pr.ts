import { Command } from 'commander'
import { runWorkflow } from '../runWorkflow'
import { getBaseWorkflowOptions } from '../utils/command'
import { prWorkflow } from '../workflows/pr.workflow'

export const prCommand = new Command('pr')
  .description('Create a GitHub pull request')
  .argument('[message]', 'Optional context for the pull request generation')
  .action(async (message, _options, command: Command) => {
    const workflowOpts = getBaseWorkflowOptions(command)
    const result = await runWorkflow(
      prWorkflow,
      { context: message },
      { commandName: 'pr', context: workflowOpts, logger: workflowOpts.logger, errorResult: 'structured' },
    )
    if ('errorType' in result && result.errorType !== 'user_cancelled') command.error(result.reason)
  })
