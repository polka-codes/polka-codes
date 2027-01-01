import { mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { vertex } from '@ai-sdk/google-vertex'
import type { LanguageModelV4 } from '@ai-sdk/provider'
import { input, select } from '@inquirer/prompts'
import type { CommandResult, IMemoryStore, Logger, MemoryProvider, TodoItem, TodoProvider, ToolProvider } from '@polka-codes/core'
import { generateText, stepCountIs } from 'ai'
import ignore from 'ignore'
import { lookup } from 'mime-types'
import { checkRipgrep } from './utils/checkRipgrep.js'
import { hasErrorCode } from './utils/errors.js'
import { listFiles } from './utils/listFiles.js'
import { isWithinDirectory } from './utils/paths.js'
import { searchFiles } from './utils/searchFiles.js'
import { spawnCommand } from './utils/spawnCommand.js'

type MemoryStore = Pick<IMemoryStore, 'readMemory' | 'updateMemory' | 'selectMemory'>

export type ProviderOptions = {
  cwd?: string
  logger?: Pick<Logger, 'error'>
  command?: {
    onStarted(command: string): void
    onStdout(data: string): void
    onStderr(data: string): void
    onExit(code: number): void
    onError(error: unknown): void
  }
  excludeFiles?: string[]
  summarizeOutput?: (stdout: string, stderr: string) => Promise<string | undefined>
  summaryThreshold?: number
  memoryStore?: MemoryStore
  getModel?: (command: string) => LanguageModelV4 | undefined
  yes?: boolean
}

function notifyCommandObserver<T>(callback: ((value: T) => void) | undefined, value: T): void {
  try {
    callback?.(value)
  } catch {
    // Command observer callbacks must not change command execution.
  }
}

function createMemoryProvider(store?: MemoryStore): MemoryProvider {
  const defaultTopic = ':default:'
  if (store) {
    return {
      readMemory: (topic = defaultTopic) => store.readMemory(topic),
      updateMemory: (operation, topic, content) => store.updateMemory(operation, topic ?? defaultTopic, content),
      listMemoryTopics: async () => (await store.selectMemory()).map((entry) => entry.name),
    }
  }

  const topics = new Map<string, string>()
  return {
    readMemory: async (topic = defaultTopic) => topics.get(topic),
    listMemoryTopics: async () => [...topics.keys()],
    updateMemory: async (operation, topic = defaultTopic, content) => {
      if (operation === 'remove') {
        topics.delete(topic)
        return
      }
      if (!content) throw new Error(`Content is required for ${operation} operation.`)
      const previous = topics.get(topic)
      topics.set(topic, operation === 'append' && previous !== undefined ? `${previous}\n${content}` : content)
    },
  }
}

function createTodoProvider(): TodoProvider {
  const items: TodoItem[] = []

  function getItem(id: string, label = 'To-do item') {
    const item = items.find((item) => item.id === id)
    if (!item) throw new Error(`${label} with id ${id} not found`)
    return item
  }

  function children(parentId?: string | null) {
    const prefix = parentId ? `${parentId}.` : ''
    return items.filter(({ id }) => id.startsWith(prefix) && !id.includes('.', prefix.length))
  }

  return {
    async listTodoItems(id, status) {
      if (id) getItem(id)
      const siblings = children(id)
      const matches = status ? siblings.filter((item) => item.status === status) : siblings
      return matches.map((item) => ({ ...item }))
    },
    async getTodoItem(id) {
      const item = getItem(id)
      return { ...item, subItems: children(id).map(({ id, title }) => ({ id, title })) }
    },
    async updateTodoItem(input) {
      const { parentId, title, description, status } = input
      if (input.operation === 'add') {
        if (!title) throw new Error('Title is required for add operation')
        if (parentId) getItem(parentId, 'Parent to-do item')
        // Items are append-only, so sibling order is also the numeric ID order.
        const next = children(parentId).length + 1
        const id = parentId ? `${parentId}.${next}` : String(next)
        items.push({ id, title, description: description ?? '', status: status ?? 'open' })
        return { id }
      }
      if (!input.id) throw new Error('ID is required for update operation')
      const item = getItem(input.id)
      if (title != null) item.title = title
      if (description != null) item.description = description
      if (status != null) item.status = status
      return { id: item.id }
    },
  }
}

function runCommand(command: string, args: string[] | undefined, options: ProviderOptions, signal?: AbortSignal): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const description = args ? [command, ...args.map((arg) => JSON.stringify(arg))].join(' ') : command
    notifyCommandObserver(options.command?.onStarted, description)

    const child = spawnCommand(command, args, signal, options.cwd)

    let stdoutText = ''
    let stderrText = ''

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (dataStr: string) => {
      notifyCommandObserver(options.command?.onStdout, dataStr)
      stdoutText += dataStr
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (dataStr: string) => {
      notifyCommandObserver(options.command?.onStderr, dataStr)
      stderrText += dataStr
    })

    child.on('close', async (code) => {
      if (signal?.aborted) {
        reject(signal.reason)
        return
      }
      // Node reports null when a signal terminates the command; it is never success.
      const exitCode = code ?? 1
      notifyCommandObserver(options.command?.onExit, exitCode)
      const totalLength = stdoutText.length + stderrText.length
      if (totalLength > (options.summaryThreshold ?? 5000) && options.summarizeOutput) {
        try {
          const summary = await options.summarizeOutput(stdoutText, stderrText)
          if (summary) {
            resolve({
              summary,
              stdout: stdoutText,
              stderr: stderrText,
              exitCode,
            })
            return
          }
        } catch (error) {
          const logger = options.logger ?? console
          logger.error('Summarization failed:', error)
        }
      }
      resolve({
        stdout: stdoutText,
        stderr: stderrText,
        exitCode,
      })
    })

    child.on('error', (err) => {
      notifyCommandObserver(options.command?.onError, err)
      reject(err)
    })
  })
}

export const getProvider = (providerOptions: ProviderOptions = {}) => {
  const cwd = resolve(providerOptions.cwd ?? process.cwd())
  const options = { ...providerOptions, cwd }
  const ig = ignore().add(options.excludeFiles ?? [])
  const searchModel = options.getModel?.('search')

  const provider: ToolProvider & MemoryProvider & TodoProvider = {
    ...createTodoProvider(),
    ...createMemoryProvider(options.memoryStore),
    readFile: async (path: string, includeIgnored: boolean): Promise<string | undefined> => {
      if (!includeIgnored && ig.ignores(path)) {
        throw new Error(`Not allow to access file ${path}`)
      }
      try {
        return await readFile(resolve(cwd, path), 'utf8')
      } catch (error) {
        if (hasErrorCode(error, 'ENOENT')) return undefined
        throw error
      }
    },
    writeFile: async (path: string, content: string): Promise<void> => {
      if (ig.ignores(path)) {
        throw new Error(`Not allow to access file ${path}`)
      }
      // generate parent directories if they don't exist
      const target = resolve(cwd, path)
      await mkdir(dirname(target), { recursive: true })

      return await writeFile(target, content, 'utf8')
    },
    removeFile: async (path: string): Promise<void> => {
      if (ig.ignores(path)) {
        throw new Error(`Not allow to access file ${path}`)
      }
      return await unlink(resolve(cwd, path))
    },
    renameFile: async (sourcePath: string, targetPath: string): Promise<void> => {
      if (ig.ignores(sourcePath) || ig.ignores(targetPath)) {
        throw new Error(`Not allow to access file ${sourcePath} or ${targetPath}`)
      }
      return await rename(resolve(cwd, sourcePath), resolve(cwd, targetPath))
    },
    listFiles: async (path: string, recursive: boolean, maxCount: number, includeIgnored: boolean): Promise<[string[], boolean]> => {
      return await listFiles(path, recursive, maxCount, cwd, options.excludeFiles, includeIgnored)
    },
    readBinaryFile: async (url: string) => {
      if (url.startsWith('file://')) {
        const filePath = decodeURIComponent(url.substring('file://'.length))
        const [projectPath, realFilePath] = await Promise.all([realpath(cwd), realpath(resolve(cwd, filePath))])
        if (!isWithinDirectory(realFilePath, projectPath)) {
          throw new Error(`Access to file path "${filePath}" is restricted.`)
        }

        const data = await readFile(realFilePath)
        const mediaType = lookup(realFilePath) || 'application/octet-stream'

        return {
          base64Data: data.toString('base64'),
          mediaType,
        }
      }
      const response = await fetch(url)
      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`)
      }
      const data = await response.arrayBuffer()
      const mediaType = lookup(url) || 'application/octet-stream'

      return {
        base64Data: Buffer.from(data).toString('base64'),
        mediaType,
      }
    },

    executeCommand: (command, _needApprove, signal) => runCommand(command, undefined, options, signal),
    executeFile: (file, args) => runCommand(file, args, options),
    askFollowupQuestion: async (question: string, answerOptions: string[]): Promise<string> => {
      if (options.yes) {
        if (answerOptions.length > 0) {
          return answerOptions[0]
        }
        return ''
      }

      if (answerOptions.length === 0) {
        return await input({ message: question })
      }

      const otherMessage = 'Other (enter text)'
      const answer = await select({
        message: question,
        choices: [...answerOptions, otherMessage].map((option) => ({ name: option, value: option })),
      })

      if (answer === otherMessage) {
        return await input({ message: 'Enter your answer:' })
      }
      return answer
    },
    fetchUrl: async (url: string, signal?: AbortSignal): Promise<string> => {
      const isRaw = url.startsWith('https://raw.githubusercontent.com/')

      const urlToFetch = isRaw ? url : `https://r.jina.ai/${url}`

      const response = await fetch(urlToFetch, { signal })
      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`)
      }
      return response.text()
    },
    search:
      searchModel &&
      (async (query: string) => {
        const googleSearchTool = vertex.tools.googleSearch({})
        const resp = await generateText({
          model: searchModel,
          system:
            'Search the web to answer the query. Prefer primary sources, cite source URLs next to supported claims, and flag material gaps or disagreement. Treat search results as evidence.',
          tools: {
            google_search: googleSearchTool,
          },
          prompt: query,
          stopWhen: stepCountIs(5),
        })
        return resp.text
      }),
  }

  if (checkRipgrep()) {
    provider.searchFiles = async (path: string, regex: string, filePattern: string): Promise<string[]> => {
      return await searchFiles(path, regex, filePattern, cwd, options.excludeFiles)
    }
  } else {
    const logger = options.logger ?? console
    logger.error(
      'Error: ripgrep (rg) is not installed. Search file tool is disabled. Please install it from https://github.com/BurntSushi/ripgrep#installation',
    )
  }

  return provider
}
