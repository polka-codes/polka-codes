import { expect, test } from 'bun:test'
import { createWorkflowTestContext, formatModelRequest, jsonModelRound } from '../test/workflow-fixtures'
import { prWorkflow } from './pr.workflow'

const input = { interactive: false, additionalTools: {} }

test('should create PR with user context', async () => {
  const { tools, context } = createWorkflowTestContext()

  // Mock the sequence of executeCommand calls
  tools.executeCommand
    .mockResolvedValueOnce({ exitCode: 0, stdout: 'gh version 2.40.0', stderr: '' }) // gh --version
    .mockResolvedValueOnce({ exitCode: 0, stdout: 'feature/add-auth\n', stderr: '' }) // git rev-parse
    .mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: 'no GitHub remote' }) // gh repo view
    .mockResolvedValueOnce({ exitCode: 0, stdout: 'refs/remotes/origin/master\n', stderr: '' }) // origin/HEAD
    .mockResolvedValueOnce({ exitCode: 0, stdout: 'abc123\n', stderr: '' }) // remote base commit
    .mockResolvedValueOnce({
      exitCode: 0,
      stdout: 'abc1234 feat: add authentication module\n\nVerified with bun test src/auth.test.ts.\n\ndef5678 fix: resolve login bug\n',
      stderr: '',
    }) // git log
    .mockResolvedValueOnce({
      exitCode: 0,
      stdout: `--- a/src/auth.ts
+++ b/src/auth.ts
@@ -1 +1,4 @@
+export function authenticate() {
+  return true;
+}
 export function login() {}`,
      stderr: '',
    }) // git diff

  const details = {
    title: 'feat: add authentication feature',
    description:
      'This PR implements the authentication feature for the application.\n\n### Changes\n- Added authenticate function\n- Fixed login bug',
  }
  tools.generateText.mockResolvedValue(jsonModelRound(details))
  tools.createPullRequest.mockImplementation(async (input) => input)

  const result = await prWorkflow({ ...input, context: 'Implementing new authentication feature' }, context)

  expect(result).toEqual(details)
  expect(tools.createPullRequest).toHaveBeenCalledWith(details)
  expect(tools.executeCommand).toHaveBeenCalledTimes(7)
  expect(tools.executeCommand).toHaveBeenCalledWith({
    command: 'git',
    args: ['--no-pager', 'diff', '--no-color', 'abc123...HEAD'],
  })
  expect(tools.generateText).toHaveBeenCalledTimes(1)
  expect(formatModelRequest(tools.generateText.mock.calls[0][0])).toMatchSnapshot()
  expect(tools.createPullRequest).toHaveBeenCalledTimes(1)
})

test('should fail when GitHub CLI is not installed', async () => {
  const { tools, context } = createWorkflowTestContext()

  tools.executeCommand.mockResolvedValueOnce({
    exitCode: 1,
    stdout: '',
    stderr: 'command not found: gh',
  })

  await expect(prWorkflow(input, context)).rejects.toThrow(
    'GitHub CLI (gh) is not installed. Please install it from https://cli.github.com/',
  )
})

test('should fail when unable to determine default branch', async () => {
  const { tools, context } = createWorkflowTestContext()

  tools.executeCommand
    .mockResolvedValueOnce({ exitCode: 0, stdout: 'gh version 2.40.0', stderr: '' }) // gh --version
    .mockResolvedValueOnce({ exitCode: 0, stdout: 'feature/my-branch\n', stderr: '' }) // git rev-parse
    .mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: '' }) // no origin/HEAD
    .mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: 'not a git repository' }) // gh repo view
    .mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: '' }) // git show-ref master
    .mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: '' }) // git show-ref main
    .mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: '' }) // git show-ref develop
    .mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: 'fatal: No remote named origin' }) // git remote show origin

  await expect(prWorkflow(input, context)).rejects.toThrow('Could not determine default branch name.')
})
