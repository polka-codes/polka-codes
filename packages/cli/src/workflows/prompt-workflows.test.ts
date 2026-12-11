import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listSkillsToolInfo, loadSkillToolInfo, readSkillFileToolInfo } from '@polka-codes/core'
import { parse } from 'yaml'
import { toJSONSchema } from 'zod'
import { createAgentModelRound, createWorkflowTestContext, formatModelRequest } from '../test/workflow-fixtures'
import { toolHandlers } from '../tool-implementations'
import { createGitAwareTools } from './git-file-tools'
import { initWorkflow } from './init.workflow'
import { initScriptWorkflow } from './init-script.workflow'
import { metaWorkflow } from './meta.workflow'

const input = {
  interactive: false,
  additionalTools: {},
  config: { loadRules: { 'AGENTS.md': false, 'CLAUDE.md': false } },
}

test('exposes built-in, skill, and commit-scoped tool descriptions and input schemas', () => {
  const revision = '0123456789abcdef'
  const toolGroups = [
    { definitions: [...toolHandlers.values(), listSkillsToolInfo, loadSkillToolInfo, readSkillFileToolInfo], suffix: '' },
    { definitions: createGitAwareTools(revision), suffix: ' (commit scope)' },
  ]
  for (const { definitions, suffix } of toolGroups) {
    for (const { name, description, parameters } of definitions) {
      const schema = toJSONSchema(parameters, { io: 'input' })
      expect(JSON.stringify({ description, inputSchema: schema }, null, 2)).toMatchSnapshot(`${name}${suffix}`)
    }
  }
})

test('config analysis sends the project instructions and YAML output contract', async () => {
  const analysisInput = { ...input, configPath: '.polkacodes.prompt-test.yml' }
  const { context, tools } = createWorkflowTestContext()
  tools.generateText.mockResolvedValue(createAgentModelRound([{ role: 'assistant', content: '{"yaml":"scripts: {}"}' }]))
  await initWorkflow(analysisInput, context)
  expect(tools.writeToFile).toHaveBeenCalledWith({ path: analysisInput.configPath, content: 'scripts: {}\n' })
  expect(formatModelRequest(tools.generateText.mock.calls[0][0])).toMatchSnapshot()
})

test('config analysis validates generated YAML before writing it', async () => {
  const { context, tools } = createWorkflowTestContext()
  tools.generateText.mockResolvedValue(createAgentModelRound([{ role: 'assistant', content: '{"yaml":"scripts: invalid"}' }]))

  await expect(initWorkflow({ ...input, configPath: '.polkacodes.prompt-test.yml' }, context)).rejects.toThrow('scripts')
  expect(tools.writeToFile).not.toHaveBeenCalled()
})

test('config analysis preserves existing scripts and exclusions when applying additions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'init-config-'))
  const configPath = join(dir, '.polkacodes.yml')
  const { context, tools } = createWorkflowTestContext()
  try {
    await writeFile(configPath, 'scripts: {build: bun build}\nexcludeFiles: [.env]\n')
    tools.generateText.mockResolvedValue(
      createAgentModelRound([{ role: 'assistant', content: JSON.stringify({ yaml: 'scripts: {test: bun test}\nexcludeFiles: [keys]' }) }]),
    )
    await initWorkflow({ ...input, configPath }, context)
    expect(parse(tools.writeToFile.mock.calls[0][0].content)).toEqual({
      scripts: { build: 'bun build', test: 'bun test' },
      excludeFiles: ['.env', 'keys'],
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('script generation sends the requested name, requirements, and TypeScript output contract', async () => {
  const { context, tools } = createWorkflowTestContext()
  tools.generateText.mockResolvedValue(
    createAgentModelRound([{ role: 'assistant', content: '{"plan":"Print the first argument.","script":"console.log(process.argv[2])"}' }]),
  )
  const result = await initScriptWorkflow(
    {
      ...input,
      interactive: true,
      configPath: '.polkacodes.prompt-test.yml',
      scriptName: 'check-export',
      scriptInstructions: 'Run the export check headlessly and report failures.',
    },
    context,
  )
  expect(result.scriptPath).toBe('.polka-scripts/check-export.ts')
  expect(formatModelRequest(tools.generateText.mock.calls[0][0])).toMatchSnapshot()
})

test('routing receives the request and a classification contract without task execution tools', async () => {
  const { context, tools } = createWorkflowTestContext()
  tools.generateText
    .mockResolvedValueOnce(createAgentModelRound([{ role: 'assistant', content: '{"workflow":"task"}' }]))
    .mockResolvedValueOnce(createAgentModelRound([{ role: 'assistant', content: 'The process exited successfully.' }]))
  const result = await metaWorkflow({ ...input, task: 'Run the existing export tests.' }, context)
  expect(result.workflow).toBe('task')
  expect(formatModelRequest(tools.generateText.mock.calls[0][0])).toMatchSnapshot()
})
