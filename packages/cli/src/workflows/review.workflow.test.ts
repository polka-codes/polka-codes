import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createContext } from '@polka-codes/core'
import { z } from 'zod'
import { formatModelRequest } from '../test/workflow-fixtures'
import { toolHandlers } from '../tool-implementations'
import { gitDiff } from '../tools'
import type { CliToolRegistry } from '../workflow-tools'
import { createGitAwareDiff, createGitReadFile } from './git-file-tools'
import { type ReviewFollowUp, reviewWorkflow } from './review.workflow'

const unused = async () => {
  throw new Error('Unexpected tool call')
}

test('single commits use their own changes and metadata, including clean HEAD and root commits', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'review-commit-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' })
  const requests: string[] = []
  const modelRequests: string[] = []
  let inspectCommit = false
  let inspectFollowUp: string | undefined
  const provider = {
    executeFile: async (command: string, args: string[]) => ({
      stdout: execFileSync(command, args, { cwd: dir, encoding: 'utf8' }),
      stderr: '',
      exitCode: 0,
    }),
    readFile: async (path: string) => readFile(join(dir, path), 'utf8'),
  }
  const context = createContext<CliToolRegistry>({
    executeCommand: async (input) => {
      if (input.shell) throw new Error('Unexpected shell command')
      if (input.command === 'gh') return { stdout: 'main\n', stderr: '', exitCode: 0 }
      const result = Bun.spawnSync([input.command, ...input.args], { cwd: dir })
      return { stdout: result.stdout.toString(), stderr: result.stderr.toString(), exitCode: result.exitCode ?? 1 }
    },
    generateText: async (input) => {
      const { messages } = input
      requests.push(JSON.stringify(messages))
      modelRequests.push(formatModelRequest(input))
      if (inspectCommit && messages.at(-1)?.role === 'user') {
        return {
          requestMessages: messages,
          responseMessages: [
            {
              role: 'assistant',
              content: [
                { type: 'tool-call', toolCallId: 'read', toolName: 'readFile', input: { path: 'root.txt' } },
                { type: 'tool-call', toolCallId: 'diff', toolName: 'git_diff', input: { file: 'root.txt', includeLineNumbers: false } },
                { type: 'tool-call', toolCallId: 'invalid', toolName: 'git_diff', input: { file: '' } },
              ],
            },
          ],
        }
      }
      if (inspectCommit) {
        const reply = JSON.stringify(messages.at(-1))
        expect(reply).toContain('root\\n')
        expect(reply).toContain('+root')
        expect(reply).not.toContain('unrelated worktree content')
        expect(reply).toContain('error-text')
      }
      if (inspectFollowUp) {
        if (messages.at(-1)?.role === 'user') {
          return {
            requestMessages: messages,
            responseMessages: [
              {
                role: 'assistant',
                content: [
                  {
                    type: 'tool-call',
                    toolCallId: 'worktree-diff',
                    toolName: 'git_diff',
                    input: { file: 'next.txt', commitRange: inspectFollowUp },
                  },
                ],
              },
            ],
          }
        }
        expect(JSON.stringify(messages.at(-1))).toContain('+further unstaged changes')
      }
      return {
        requestMessages: messages,
        responseMessages: [{ role: 'assistant', content: JSON.stringify({ overview: 'Reviewed', specificReviews: [] }) }],
      }
    },
    taskEvent: async () => {},
    getMemoryContext: async () => '',
    invokeTool: async ({ toolName, input, signal }) => {
      const tool = toolHandlers.get(toolName)
      if (!tool) throw new Error(`Unknown tool: ${toolName}`)
      return tool.handler(provider, z.record(z.string(), z.json()).parse(input), signal)
    },
    createCommit: unused,
    printChangeFile: unused,
    confirm: unused,
    input: unused,
    select: unused,
    readFile: unused,
    writeToFile: unused,
    readMemory: unused,
    listMemoryTopics: unused,
    updateMemory: unused,
    listTodoItems: unused,
    getTodoItem: unused,
    updateTodoItem: unused,
    createPullRequest: unused,
    runAgent: unused,
  })
  const review = (range: string) =>
    reviewWorkflow(
      { range, interactive: false, additionalTools: {}, config: { loadRules: { 'AGENTS.md': false, 'CLAUDE.md': false } } },
      context,
    )
  try {
    git('init', '-q')
    await writeFile(join(dir, 'root.txt'), 'root\n')
    git('add', '--all')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'ROOT_ONLY_MESSAGE')
    const root = git('rev-parse', 'HEAD').trim()
    await writeFile(join(dir, 'next.txt'), 'next\n')
    git('add', '--all')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'NEXT_ONLY_MESSAGE')
    const head = git('rev-parse', 'HEAD').trim()
    expect((await review('HEAD')).overview).toBe('Reviewed')
    expect(requests.at(-1)).toContain('next.txt')
    expect(requests.at(-1)).toContain('NEXT_ONLY_MESSAGE')
    expect(requests.at(-1)).not.toContain('ROOT_ONLY_MESSAGE')
    expect(requests.at(-1)).toContain(head)
    await writeFile(join(dir, 'next.txt'), 'unrelated worktree content\n')
    await writeFile(join(dir, 'root.txt'), 'unrelated worktree content\n')
    inspectCommit = true
    await review(root)
    inspectCommit = false
    expect(requests.at(-1)).toContain('root.txt')
    expect(requests.at(-1)).not.toContain('NEXT_ONLY_MESSAGE')
    expect(requests.at(-1)).not.toContain('next.txt')
    const patch = await createGitAwareDiff(root).handler(context.tools, { file: 'root.txt', includeLineNumbers: false })
    expect(patch.message).toMatchObject({ type: 'text', value: expect.stringContaining('+root') })
    for (const range of [`${root}..${head}`, `${root}...${head}`]) {
      await review(range)
      expect(requests.at(-1)).toContain('next.txt')
      expect(requests.at(-1)).not.toContain('unrelated worktree content')
    }
    const destination = 'new -> \t"你好".txt'
    git('mv', 'root.txt', destination)
    const selectedInput = {
      interactive: false,
      additionalTools: {},
      files: [join(git('rev-parse', '--show-toplevel').trim(), destination)],
    }
    expect((await reviewWorkflow(selectedInput, context)).overview).toBe('Reviewed')
    const stagedRename = await gitDiff.handler(provider, { file: destination, originalPath: 'root.txt', staged: true })
    expect(stagedRename.message).toMatchObject({ type: 'text', value: expect.stringContaining('rename from root.txt') })
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Rename root')
    expect((await reviewWorkflow({ ...selectedInput, range: `${head}..HEAD` }, context)).overview).toBe('Reviewed')
    const committedRename = await createGitAwareDiff('HEAD').handler(context.tools, { file: destination, originalPath: 'root.txt' })
    expect(committedRename.message).toMatchObject({ type: 'text', value: expect.stringContaining('rename from root.txt') })
    const content = await createGitReadFile('HEAD').handler(context.tools, { path: [destination] })
    expect(content.message).toMatchObject({ type: 'text', value: expect.stringContaining('root\n') })
    expect(requests).toHaveLength(7)

    git('add', 'next.txt')
    await writeFile(join(dir, 'next.txt'), 'further unstaged changes\n')
    await writeFile(join(dir, 'untracked.txt'), 'new file\n')
    const mixedReview = await reviewWorkflow(
      {
        interactive: false,
        additionalTools: {},
        context: 'Check for regressions in file exports.',
        config: { loadRules: { 'AGENTS.md': false, 'CLAUDE.md': false } },
      },
      context,
    )
    expect(mixedReview.overview).toBe('Reviewed')
    expect(modelRequests.at(-1)).toMatchSnapshot()

    const followUpInput = {
      interactive: false,
      additionalTools: {},
      config: { loadRules: { 'AGENTS.md': false, 'CLAUDE.md': false } },
    }
    let followUp: ReviewFollowUp | undefined
    await reviewWorkflow(
      {
        ...followUpInput,
        range: `${root}...HEAD`,
        onFollowUp: (target) => {
          followUp = target
        },
      },
      context,
    )
    expect(followUp?.base).toBe(root)
    inspectFollowUp = root
    await reviewWorkflow({ ...followUpInput, followUp }, context)
    expect(modelRequests.at(-2)?.replaceAll(root, '<base-commit>')).toMatchSnapshot()

    inspectFollowUp = undefined
    git('add', '--all')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Record fixture changes')
    git('branch', '-M', 'feature')
    git('update-ref', 'refs/remotes/origin/main', root)
    expect((await reviewWorkflow(followUpInput, context)).overview).toBe('Reviewed')
    expect(modelRequests.at(-1)).toContain(`commitRange: "${root}...HEAD"`)
    git('switch', '-qc', 'side', root)
    await writeFile(join(dir, 'side.txt'), 'merged content\n')
    git('add', 'side.txt')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Side change')
    await review('feature...side')
    expect(requests.at(-1)).toContain('Side change')
    expect(requests.at(-1)).not.toContain('Record fixture changes')
    git('switch', '-q', 'feature')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'merge', '--no-ff', '-qm', 'Merge side', 'side')
    expect((await review('HEAD')).overview).toBe('Reviewed')
    expect(requests.at(-1)).toContain('side.txt')
    const merged = await createGitAwareDiff('HEAD').handler(context.tools, { file: 'side.txt' })
    expect(merged.message).toMatchObject({ type: 'text', value: expect.stringContaining('+merged content') })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
