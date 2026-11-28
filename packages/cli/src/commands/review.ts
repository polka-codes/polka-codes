import { existsSync } from 'node:fs'
import { checkbox, select } from '@inquirer/prompts'
import { Command, InvalidOptionArgumentError, Option } from 'commander'
import { code, reviewCode } from '../api'
import { getBaseWorkflowOptions } from '../utils/command'
import { formatReviewForConsole, type ReviewResult } from '../workflows/workflow.utils'

function positiveInteger(value: string): number {
  const count = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(count) || count < 1) {
    throw new InvalidOptionArgumentError('Must be a positive integer.')
  }
  return count
}

type Findings = NonNullable<ReviewResult['specificReviews']>

async function chooseFindings(findings: Findings): Promise<Findings> {
  try {
    const answer = await select({
      message: 'Do you wish polka-codes to address the review results?',
      choices: [
        { name: 'No', value: 'no' },
        { name: 'Yes', value: 'yes' },
        { name: 'Select findings', value: 'select' },
      ],
      default: 'no',
    })
    if (answer === 'yes') return findings
    if (answer === 'no') return []
    return await checkbox({
      message: 'Select findings to address',
      choices: findings.map((finding) => ({
        name: `${finding.file}#${finding.lines} - ${finding.review.split('\n')[0]}`,
        value: finding,
        checked: true,
      })),
    })
  } catch (error) {
    if (error instanceof Error && error.name === 'ExitPromptError') return []
    throw error
  }
}

export const reviewCommand = new Command('review')
  .description('Review a GitHub pull request or local changes')
  .argument('[files...]', 'Specific files to review (use --context for review instructions)')
  .option('--pr <pr>', 'The pull request number to review', positiveInteger)
  .option('--range <range>', 'Git range to review (e.g., HEAD~3..HEAD, origin/main..HEAD)')
  .option('--context <context>', 'Additional context for the review')
  .option('--json', 'Output the review in JSON format', false)
  .option('-y, --yes', 'Automatically apply review feedback', false)
  .addOption(
    new Option('--loop [count]', 'Run up to this many reviews. Counts above 1 automatically apply feedback.')
      .default(1)
      .preset('1')
      .argParser(positiveInteger),
  )
  .action(
    async (
      files: string[],
      options: { pr?: number; range?: string; context?: string; json: boolean; yes: boolean; loop: number },
      command: Command,
    ) => {
      const { json, pr, range, loop } = options
      const workflowOpts = getBaseWorkflowOptions(command)
      const { logger } = workflowOpts
      if (json) workflowOpts.interactive = false

      let context = options.context
      if (files.length === 1 && !existsSync(files[0]) && files[0].includes(' ') && !context) {
        logger.warn(
          'Warning: The argument looks like context but was passed as a file. Treating it as context. Please use --context for review instructions in the future.',
        )
        context = files[0]
        files = []
      }

      for (let iteration = 1; iteration <= loop; iteration++) {
        if (iteration > 1) logger.debug(`Re-running review (iteration ${iteration} of ${loop})...`)
        const review = await reviewCode({ ...workflowOpts, pr, range, files: files.length ? files : undefined, context })
        if (!review) {
          process.exitCode = 1
          return
        }
        if (json) {
          console.log(JSON.stringify(review, null, 2))
          return
        }

        logger.info(formatReviewForConsole(review))
        let findings = review.specificReviews
        if (!findings?.length) {
          if (loop > 1) logger.debug('No more review feedback to apply. Exiting loop.')
          return
        }
        if (!options.yes && loop === 1) {
          if (!process.stdin.isTTY || !workflowOpts.interactive) return
          findings = await chooseFindings(findings)
          if (!findings.length) return
        }

        const feedback = formatReviewForConsole({ ...review, specificReviews: findings })
        const result = await code({ ...workflowOpts, task: `please address the review result:\n\n${feedback}` })
        if (!result.success) {
          logger.error(result.reason)
          process.exitCode = 1
          return
        }
      }
    },
  )
