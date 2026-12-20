import { expect, mock, test } from 'bun:test'
import { createTask } from '../test-fixtures'
import type { CliWorkflowContext } from '../types'
import { checkTasks } from './checks'

type Execute = CliWorkflowContext['tools']['executeCommand']

test('one git snapshot covers every commit while critical file warnings remain task-specific', async () => {
  const executeCommand = mock<Execute>(async ({ command }) => ({
    stdout: command === 'git status --porcelain' ? ' M edited.ts\n' : 'main\n',
    stderr: '',
    exitCode: 0,
  }))
  const result = await checkTasks(
    [createTask({ files: ['packages/core/package.json'] }), createTask({ type: 'commit' }), createTask({ type: 'commit' })],
    executeCommand,
  )
  expect(executeCommand.mock.calls.map(([input]) => input.command)).toEqual(['git status --porcelain', 'git branch --show-current'])
  expect(result.safe).toBe(true)
  expect(result.warnings.map((w) => w.name)).toEqual([
    'critical-files',
    'uncommitted-changes',
    'working-branch',
    'uncommitted-changes',
    'working-branch',
  ])
  expect(result.warnings[0].message).toContain('packages/core/package.json')
})

test('non-commit tasks check their files without inspecting git', async () => {
  const run = mock<Execute>()
  const result = await checkTasks([createTask({ files: ['bun.lockb'] })], run)
  expect(run).not.toHaveBeenCalled()
  expect(result.warnings.map((w) => w.name)).toEqual(['critical-files'])
})

test('a clean feature branch needs no warnings', async () => {
  const executeCommand: Execute = async ({ command }) => ({ stdout: command.includes('branch') ? 'feature' : '', exitCode: 0, stderr: '' })
  const result = await checkTasks([createTask({ type: 'commit' })], executeCommand)
  expect(result.warnings).toEqual([])
  expect(result.failed).toEqual([])
})

test('unavailable git details do not imply a clean repository', async () => {
  const executeCommand = mock<Execute>()
    .mockResolvedValueOnce({ exitCode: 128, stdout: '', stderr: 'not a git repository' })
    .mockRejectedValueOnce(new Error('git not found'))
  const result = await checkTasks([createTask({ type: 'commit' })], executeCommand)
  expect(result.safe).toBe(true)
  expect(result.warnings.map((w) => w.name)).toEqual(['uncommitted-changes', 'working-branch'])
})
