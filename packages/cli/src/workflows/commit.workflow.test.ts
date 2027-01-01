import { describe, expect, test } from 'bun:test'
import { UserCancelledError } from '../errors'
import { createWorkflowTestContext, formatModelRequest, jsonModelRound } from '../test/workflow-fixtures'
import { commitWorkflow } from './commit.workflow'

describe('commitWorkflow', () => {
  const defaultInput = {
    interactive: false,
    additionalTools: {},
  }

  test('should generate commit message with staged files', async () => {
    const { context, tools, logger } = createWorkflowTestContext()

    tools.printChangeFile.mockResolvedValue({
      stagedFiles: [{ path: 'src/file.ts', status: 'M' }],
      unstagedFiles: [],
    })
    tools.executeCommand.mockResolvedValueOnce({ exitCode: 0, stdout: 'M\0src/file.ts\0', stderr: '' }).mockResolvedValueOnce({
      exitCode: 0,
      stderr: '',
      stdout: '--- a/src/file.ts\n+++ b/src/file.ts\n@@ -1,3 +1,4 @@\n+export const newFunc = () => {}\n',
    })
    tools.generateText.mockResolvedValue(jsonModelRound({ commitMessage: 'feat: add newFunc' }))

    const result = await commitWorkflow({ ...defaultInput, context: 'This helper is shared by the format and check commands.' }, context)

    expect(result).toBe('feat: add newFunc')
    expect(tools.printChangeFile).toHaveBeenCalled()
    expect(tools.executeCommand).toHaveBeenCalledWith({
      command: 'git',
      args: ['diff', '--name-status', '-z', '--no-color', '--staged'],
    })
    expect(tools.executeCommand).toHaveBeenCalledWith({
      command: 'git',
      args: ['diff', '--staged'],
    })
    expect(tools.generateText).toHaveBeenCalled()
    expect(formatModelRequest(tools.generateText.mock.calls[0][0])).toMatchSnapshot()
    expect(logger.info).toHaveBeenCalledWith('\nCommit message:\nfeat: add newFunc')
    expect(tools.createCommit).toHaveBeenCalledWith({
      message: 'feat: add newFunc',
    })
  })

  test('should auto-stage all files when all=true', async () => {
    const { context, tools } = createWorkflowTestContext()

    tools.printChangeFile.mockResolvedValue({
      stagedFiles: [],
      unstagedFiles: [{ path: 'src/file.ts', status: 'M' }],
    })
    tools.executeCommand.mockResolvedValue({ exitCode: 0, stdout: 'M\0src/file.ts\0', stderr: '' })
    tools.generateText.mockResolvedValue(jsonModelRound({ commitMessage: 'feat: stage file' }))

    const result = await commitWorkflow({ ...defaultInput, all: true }, context)

    expect(result).toBe('feat: stage file')
    expect(tools.executeCommand).toHaveBeenCalledWith({
      command: 'git',
      args: ['add', '--all'],
    })
    expect(tools.generateText).toHaveBeenCalled()
    expect(tools.createCommit).toHaveBeenCalledWith({
      message: 'feat: stage file',
    })
  })

  test('should stage all files when all=true and files are already staged', async () => {
    const { context, tools } = createWorkflowTestContext()

    tools.printChangeFile.mockResolvedValue({
      stagedFiles: [{ path: 'src/staged.ts', status: 'M' }],
      unstagedFiles: [{ path: 'src/unstaged.ts', status: 'M' }],
    })
    tools.executeCommand.mockResolvedValue({ exitCode: 0, stdout: 'M\0src/staged.ts\0M\0src/unstaged.ts\0', stderr: '' })
    tools.generateText.mockResolvedValue(jsonModelRound({ commitMessage: 'feat: stage every file' }))

    const result = await commitWorkflow({ ...defaultInput, all: true }, context)

    expect(result).toBe('feat: stage every file')
    expect(tools.executeCommand).toHaveBeenCalledWith({
      command: 'git',
      args: ['add', '--all'],
    })
    expect(tools.createCommit).toHaveBeenCalledWith({
      message: 'feat: stage every file',
    })
  })

  test('should prompt user and stage when confirmed', async () => {
    const { context, tools } = createWorkflowTestContext()

    tools.printChangeFile.mockResolvedValue({
      stagedFiles: [],
      unstagedFiles: [{ path: 'src/file.ts', status: 'M' }],
    })
    tools.confirm.mockResolvedValue(true)
    tools.executeCommand.mockResolvedValue({ exitCode: 0, stdout: 'M\0src/file.ts\0', stderr: '' })
    tools.generateText.mockResolvedValue(jsonModelRound({ commitMessage: 'feat: stage file' }))

    const result = await commitWorkflow({ ...defaultInput, interactive: true }, context)

    expect(result).toBe('feat: stage file')
    expect(tools.confirm).toHaveBeenCalledWith({
      message: 'No staged files found. Stage all files?',
      default: false,
    })
    expect(tools.executeCommand).toHaveBeenCalledWith({
      command: 'git',
      args: ['add', '--all'],
    })
    expect(tools.generateText).toHaveBeenCalled()
    expect(tools.createCommit).toHaveBeenCalledWith({
      message: 'feat: stage file',
    })
  })

  test('should throw UserCancelledError when user declines staging', async () => {
    const { context, tools } = createWorkflowTestContext()

    tools.printChangeFile.mockResolvedValue({
      stagedFiles: [],
      unstagedFiles: [{ path: 'src/file.ts', status: 'M' }],
    })
    tools.confirm.mockResolvedValue(false)

    await expect(commitWorkflow({ ...defaultInput, interactive: true }, context)).rejects.toThrow(UserCancelledError)
  })

  test('should throw error when no files to commit', async () => {
    const { context, tools } = createWorkflowTestContext()

    tools.printChangeFile.mockResolvedValue({ stagedFiles: [], unstagedFiles: [] })

    await expect(commitWorkflow({ ...defaultInput }, context)).rejects.toThrow('No files to commit. Aborting.')
  })

  test('rejects a blank generated message before committing', async () => {
    const { context, tools } = createWorkflowTestContext()
    tools.printChangeFile.mockResolvedValue({ stagedFiles: [{ path: 'src/file.ts', status: 'M' }], unstagedFiles: [] })
    tools.executeCommand.mockResolvedValue({ exitCode: 0, stdout: 'M\0src/file.ts\0', stderr: '' })
    tools.generateText.mockResolvedValue(jsonModelRound({ commitMessage: '   ' }))

    await expect(commitWorkflow(defaultInput, context)).rejects.toThrow('Failed to generate commit message')
    expect(tools.createCommit).not.toHaveBeenCalled()
  })

  test('should surface commit message generation failures', async () => {
    const { context, tools } = createWorkflowTestContext()

    tools.printChangeFile.mockResolvedValue({
      stagedFiles: [{ path: 'src/file.ts', status: 'M' }],
      unstagedFiles: [],
    })
    tools.executeCommand.mockResolvedValue({ exitCode: 0, stdout: 'M\0src/file.ts\0', stderr: '' })
    tools.generateText.mockRejectedValue(new Error('provider unavailable'))

    await expect(commitWorkflow({ ...defaultInput }, context)).rejects.toThrow('Failed to generate commit message: provider unavailable')
    expect(tools.createCommit).not.toHaveBeenCalled()
  })

  test('stops before message generation when the staged diff fails', async () => {
    const { context, tools } = createWorkflowTestContext()
    tools.printChangeFile.mockResolvedValue({ stagedFiles: [{ path: 'src/file.ts', status: 'M' }], unstagedFiles: [] })
    tools.executeCommand
      .mockResolvedValueOnce({ exitCode: 0, stdout: 'M\0src/file.ts\0', stderr: '' })
      .mockResolvedValueOnce({ exitCode: 128, stdout: '', stderr: 'index is unreadable' })

    await expect(commitWorkflow(defaultInput, context)).rejects.toThrow('Could not read the staged diff: index is unreadable')
    expect(tools.generateText).not.toHaveBeenCalled()
  })
})
