import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseGitPorcelain } from '@polka-codes/cli-shared'
import { createContext } from '@polka-codes/core'
import type { CliToolRegistry } from '../workflow-tools'
import { commitWorkflow } from './commit.workflow'
import { describeGitStatus, parseGitDiffNameStatus, parseGitDiffNumStat } from './workflow.utils'

test('real Git rename records preserve both paths and align destination statistics', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'git-paths-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' })
  const names = ['ordinary', 'a space', 'a\ttab', 'a"quote', 'an -> arrow', '你好', 'a\nnewline']
  try {
    git('init', '-q')
    for (const name of names) await writeFile(join(dir, `old-${name}`), `${name.repeat(10)}\n`)
    git('add', '--all')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial')
    for (const name of names) {
      await rename(join(dir, `old-${name}`), join(dir, `new-${name}`))
      await writeFile(join(dir, `new-${name}`), `${name.repeat(10)}\nadded\n`)
    }
    git('add', '--all')
    const status = parseGitPorcelain(git('status', '--porcelain=v1', '-z')).map(describeGitStatus)
    const diff = parseGitDiffNameStatus(git('diff', '--cached', '--name-status', '-z'))
    const stats = parseGitDiffNumStat(git('diff', '--cached', '--numstat', '-z'))
    expect(status).toHaveLength(names.length)
    expect(diff).toHaveLength(names.length)
    for (const name of names) {
      const paths = { path: `new-${name}`, originalPath: `old-${name}` }
      expect(status).toContainEqual({ ...paths, status: 'Renamed (staged)' })
      expect(diff).toContainEqual({ ...paths, status: 'Renamed' })
      expect(stats.get(`new-${name}`)).toEqual({ insertions: 1, deletions: 0 })
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test.each(['literal[ab].txt', ':(glob)*.txt', '--all'])('commit file selection preserves the literal filename %s', async (file) => {
  const dir = await mkdtemp(join(tmpdir(), 'commit-paths-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' })
  const unused = async () => {
    throw new Error('Unexpected tool call')
  }
  const context = createContext<CliToolRegistry>({
    executeCommand: async (input) => {
      if (input.shell) throw new Error('Unexpected shell command')
      return { stdout: execFileSync(input.command, input.args, { cwd: dir, encoding: 'utf8' }), stderr: '', exitCode: 0 }
    },
    printChangeFile: async () => ({
      stagedFiles: [],
      unstagedFiles: parseGitPorcelain(git('status', '--porcelain=v1', '-z')).map(describeGitStatus),
    }),
    createCommit: async ({ message }) => {
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', message)
      return { message }
    },
    generateText: async ({ messages }) => ({
      requestMessages: messages,
      responseMessages: [{ role: 'assistant', content: JSON.stringify({ commitMessage: 'Update selected file' }) }],
    }),
    taskEvent: async () => {},
    invokeTool: unused,
    confirm: unused,
    input: unused,
    select: unused,
    readFile: unused,
    writeToFile: unused,
    getMemoryContext: unused,
    readMemory: unused,
    listMemoryTopics: unused,
    updateMemory: unused,
    listTodoItems: unused,
    getTodoItem: unused,
    updateTodoItem: unused,
    createPullRequest: unused,
    runAgent: unused,
  })
  try {
    git('init', '-q')
    for (const name of [file, 'literala.txt']) await writeFile(join(dir, name), 'before\n')
    git('add', '--all')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial')
    for (const name of [file, 'literala.txt']) await writeFile(join(dir, name), 'after\n')
    await commitWorkflow({ files: [file], interactive: false, additionalTools: {} }, context)
    expect(git('diff', '--name-only', '-z', 'HEAD~1', 'HEAD')).toBe(`${file}\0`)
    expect(git('diff', '--name-only', '-z')).toBe('literala.txt\0')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
