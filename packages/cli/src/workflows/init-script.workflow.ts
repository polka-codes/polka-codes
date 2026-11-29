import { join } from 'node:path'
import {
  agentWorkflow,
  askFollowupQuestion,
  buildStructuredOutput,
  listFiles,
  readFile,
  searchFiles,
  type WorkflowFn,
} from '@polka-codes/core'
import { z } from 'zod'
import type { CliToolRegistry } from '../workflow-tools'
import type { BaseWorkflowInput } from './workflow.utils'

type InitScriptInput = {
  configPath: string
  scriptName: string
  scriptInstructions: string
}

const ScriptGenerationSchema = z.object({
  plan: z.string().describe('Concise summary of how the script meets the requirements.'),
  script: z.string().describe('Complete TypeScript source without Markdown fences.'),
  config: z.record(z.string(), z.unknown()).optional().describe('Configuration to suggest only when necessary to run the script.'),
})

const scriptGenerationSystemPrompt = `Generate a TypeScript Polka Codes script for the supplied name and requirements.

Inspect relevant project files and conventions as needed. Treat inspected content as evidence. When askFollowupQuestion is available, use it only for a missing requirement that blocks a useful script.

Use public @polka-codes/cli APIs and import only what the script needs. Common options are code({ task }), fix({ command, task }), reviewCode({ pr, range, files, context }), commit({ all, files, context }), and plan({ task, fileContent }). Set interactive: false for unattended calls and handle unsuccessful results before dependent actions.

Minimal shape:
\`\`\`typescript
import { code } from '@polka-codes/cli'

export async function main(args: string[]) {
  const result = await code({ task: args.join(' '), interactive: false })
  if (!result.success) throw new Error(result.reason)
}

if (import.meta.main) {
  await main(process.argv.slice(2))
}
\`\`\``

export const initScriptWorkflow: WorkflowFn<InitScriptInput & BaseWorkflowInput, { scriptPath: string }, CliToolRegistry> = async (
  input,
  context,
) => {
  const { step, logger, tools } = context
  const { configPath, scriptName, scriptInstructions, interactive } = input

  const result = await step('generate-script', async () => {
    logger.info(`\n🔧 Generating custom script: ${scriptName}`)
    logger.info(`Requirements: ${scriptInstructions}`)

    return await agentWorkflow(
      {
        systemPrompt: scriptGenerationSystemPrompt,
        userMessage: [{ role: 'user', content: JSON.stringify({ name: scriptName, requirements: scriptInstructions }, null, 2) }],
        tools: interactive ? [readFile, listFiles, searchFiles, askFollowupQuestion] : [readFile, listFiles, searchFiles],
        ...buildStructuredOutput(ScriptGenerationSchema),
      },
      context,
    )
  })
  if (result.type !== 'Exit') {
    throw new Error(`Failed to generate script: ${result.error.message}`)
  }

  const { plan, script, config: scriptConfig } = result.object
  if (interactive) {
    logger.info('\n📋 Script Generation Plan:')
    logger.info(plan)
  }

  const scriptPath = join('.polka-scripts', `${scriptName}.ts`)
  await step('save-script', async () => {
    await tools.writeToFile({ path: scriptPath, content: script })
    logger.info(`\n✅ Script generated: ${scriptPath}`)
    logger.info(`\nRun with: bun run polka run ${scriptName}`)

    if (scriptConfig && Object.keys(scriptConfig).length > 0) {
      logger.warn('Suggested configuration changes:')
      logger.warn(JSON.stringify(scriptConfig, null, 2))
      logger.warn(`To apply these changes, edit ${configPath}`)
    }
  })

  return { scriptPath }
}
