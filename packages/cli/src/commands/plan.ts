import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { hasErrorCode } from '@polka-codes/cli-shared'
import { Command } from 'commander'
import { plan } from '../api'
import { readFileAttachments } from '../file-attachments'
import { getBaseWorkflowOptions } from '../utils/command'

export const planCommand = new Command('plan')
  .description('Create or update a plan for a task.')
  .argument('[task]', 'The task to plan.')
  .option('-p, --plan-file <path>', 'The path to the plan file.')
  .action(async (task: string | undefined, { planFile }: { planFile?: string }, command: Command) => {
    const workflowOpts = getBaseWorkflowOptions(command)
    const { logger } = workflowOpts
    let fileContent: string | undefined

    if (planFile) {
      try {
        fileContent = await readFile(resolve(workflowOpts.baseDir ?? process.cwd(), planFile), 'utf8')
      } catch (error) {
        if (!hasErrorCode(error, 'ENOENT')) {
          logger.error(`Could not read the plan file '${planFile}': ${error instanceof Error ? error.message : String(error)}`)
          process.exitCode = 1
          return
        }
      }
    }

    if (!task?.trim() && !workflowOpts.interactive && !fileContent?.trim()) {
      logger.error('Provide a task or an existing plan file.')
      process.exitCode = 1
      return
    }

    const files = await readFileAttachments(workflowOpts.file, workflowOpts.baseDir)
    const result = await plan({ ...workflowOpts, task: task?.trim() || undefined, fileContent, planFile, files })
    if (!result) process.exitCode = 1
  })
