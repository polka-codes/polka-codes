import { StringDecoder } from 'node:string_decoder'
import { Command } from 'commander'
import { code } from '../api'
import { readFileAttachments } from '../file-attachments'
import { getBaseWorkflowOptions } from '../utils/command'
import { getUserInput } from '../utils/userInput'

async function readStdin(): Promise<string> {
  const stdin = process.stdin
  if (stdin.isTTY || stdin.readableEnded) return ''

  return new Promise((resolve, reject) => {
    const decoder = new StringDecoder('utf8')
    let input = ''
    const cleanup = () => {
      clearTimeout(timeout)
      stdin.off('data', onData)
      stdin.off('end', onEnd)
      stdin.off('error', onError)
      stdin.pause()
    }
    const onData = (chunk: Buffer) => {
      clearTimeout(timeout)
      input += decoder.write(chunk)
    }
    const onEnd = () => {
      cleanup()
      resolve(input + decoder.end())
    }
    const onError = (error: Error) => {
      cleanup()
      reject(error)
    }
    // Allow the CLI to continue when stdin is open but nobody has started a pipe.
    const timeout = setTimeout(onEnd, 1000)
    stdin.on('data', onData)
    stdin.once('end', onEnd)
    stdin.once('error', onError)
  })
}

export async function runCode(task: string | undefined, _options: unknown, command: Command) {
  const workflowOpts = getBaseWorkflowOptions(command)
  const files = await readFileAttachments(workflowOpts.file, workflowOpts.baseDir)
  let taskInput = (await readStdin()).trim() || task?.trim()

  if (!taskInput && files.length > 0) {
    taskInput = 'Implement the changes based on the provided files.'
  }
  if (!taskInput) {
    if (!workflowOpts.interactive) command.error('Provide a task or attach a file with --file.')
    taskInput = (await getUserInput('What feature or task do you want to implement?'))?.trim()
    if (!taskInput) return
  }

  const result = await code({ ...workflowOpts, task: taskInput, files })
  if (!result.success && result.errorType !== 'user_cancelled') process.exitCode = 1
}

export const codeCommand = new Command('code')
  .description('Plan and implement a feature or task using architect and coder agents.')
  .argument('[task]', 'The task to plan and implement.')
  .action(runCode)
