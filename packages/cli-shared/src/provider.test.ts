import { describe, expect, it, mock } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { getProvider } from './provider'
import { SQLiteMemoryStore } from './sqlite-memory-store'

const stdinEofFixturePath = fileURLToPath(new URL('./test-fixtures/read-stdin-until-eof.mjs', import.meta.url))

describe('getProvider', () => {
  describe('executeFile', () => {
    it('passes arguments literally without shell expansion', async () => {
      const provider = getProvider()
      if (!provider.executeFile) throw new Error('executeFile not defined')
      const args = ['a b', "a'b", '$(printf injected)', '; printf injected', '%PATH%', '$HOME', 'é']
      const result = await provider.executeFile(process.execPath, [
        '-e',
        'process.stdout.write(JSON.stringify(process.argv.slice(1)))',
        ...args,
      ])
      expect(result.exitCode).toBe(0)
      expect(JSON.parse(result.stdout)).toEqual(args)
      expect(result.stderr).toBe('')
    })

    it('preserves stdin closure, exit status, and output summarization', async () => {
      const provider = getProvider({ summaryThreshold: 0, summarizeOutput: async () => 'summary' })
      if (!provider.executeFile) throw new Error('executeFile not defined')
      expect(await provider.executeFile(process.execPath, [stdinEofFixturePath])).toEqual({
        stdout: 'out',
        stderr: 'err',
        exitCode: 7,
        summary: 'summary',
      })
    })
  })

  describe('askFollowupQuestion', () => {
    it('should return first option when yes is true and options are provided', async () => {
      const provider = getProvider({ yes: true })
      if (!provider.askFollowupQuestion) throw new Error('askFollowupQuestion not defined')
      const result = await provider.askFollowupQuestion('Question?', ['Option 1', 'Option 2'])
      expect(result).toBe('Option 1')
    })

    it('should return empty string when yes is true and no options are provided', async () => {
      const provider = getProvider({ yes: true })
      if (!provider.askFollowupQuestion) throw new Error('askFollowupQuestion not defined')
      const result = await provider.askFollowupQuestion('Question?', [])
      expect(result).toBe('')
    })
  })

  describe('executeCommand', () => {
    it('cancels a running command without starting output summarization', async () => {
      const controller = new AbortController()
      let summaries = 0
      const provider = getProvider({
        command: {
          onStarted() {},
          onStdout() {
            controller.abort(new Error('Step cancelled'))
          },
          onStderr() {},
          onExit() {},
          onError() {},
        },
        summaryThreshold: 0,
        summarizeOutput: async () => {
          summaries++
          return 'summary'
        },
      })
      if (!provider.executeCommand) throw new Error('executeCommand not defined')
      await expect(provider.executeCommand('printf ready; exec sleep 60', false, controller.signal)).rejects.toThrow()
      await Bun.sleep(10)
      expect(summaries).toBe(0)
    })

    it.each([false, true])('fails a signal-terminated command with output summarization %s', async (summarize) => {
      const onExit = mock(() => {})
      const provider = getProvider({
        command: { onExit, onStarted() {}, onStdout() {}, onStderr() {}, onError() {} },
        ...(summarize ? { summaryThreshold: 0, summarizeOutput: async () => 'summary' } : {}),
      })
      if (!provider.executeCommand) throw new Error('executeCommand not defined')
      const result = await provider.executeCommand("printf 'before signal'; kill -TERM $$", false)
      expect(result).toMatchObject({ stdout: 'before signal', exitCode: 1 })
      expect(onExit).toHaveBeenCalledWith(1)
    })

    it('closes stdin while preserving command results and observers', async () => {
      const onStarted = mock(() => {})
      const onStdout = mock(() => {})
      const onStderr = mock(() => {})
      const onExit = mock(() => {})
      const onError = mock(() => {})
      const summarizeOutput = mock(async () => 'summary')
      const provider = getProvider({
        command: {
          onStarted,
          onStdout,
          onStderr,
          onExit,
          onError,
        },
        summaryThreshold: 0,
        summarizeOutput,
      })
      if (!provider.executeCommand) throw new Error('executeCommand not defined')
      const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(stdinEofFixturePath)}`

      const result = await provider.executeCommand(command, false)

      expect(result).toEqual({
        stdout: 'out',
        stderr: 'err',
        exitCode: 7,
        summary: 'summary',
      })
      expect(onStarted).toHaveBeenCalledWith(command)
      expect(onStdout).toHaveBeenCalledWith('out')
      expect(onStderr).toHaveBeenCalledWith('err')
      expect(onExit).toHaveBeenCalledWith(7)
      expect(onError).not.toHaveBeenCalled()
      expect(summarizeOutput).toHaveBeenCalledWith('out', 'err')
    })

    it('does not let command observer failures alter command results', async () => {
      const provider = getProvider({
        command: {
          onStarted: mock(() => {
            throw new Error('started observer failed')
          }),
          onStdout: mock(() => {
            throw new Error('stdout observer failed')
          }),
          onStderr: mock(() => {
            throw new Error('stderr observer failed')
          }),
          onExit: mock(() => {
            throw new Error('exit observer failed')
          }),
          onError: mock(() => {
            throw new Error('error observer failed')
          }),
        },
      })
      if (!provider.executeCommand) throw new Error('executeCommand not defined')

      const result = await provider.executeCommand("printf 'out'; printf 'err' >&2", false)

      expect(result).toMatchObject({
        stdout: 'out',
        stderr: 'err',
        exitCode: 0,
      })
    })
  })

  it('assigns distinct IDs on concurrent to-do additions and lists only immediate children in numeric order', async () => {
    const { listTodoItems, getTodoItem, updateTodoItem } = getProvider()
    const parents = await Promise.all(['Release', 'Cleanup'].map((title) => updateTodoItem({ operation: 'add', title })))
    expect(parents).toEqual([{ id: '1' }, { id: '2' }])
    const titles = Array.from({ length: 11 }, (_, i) => `Change ${i + 1}`)
    await Promise.all(titles.map((title) => updateTodoItem({ operation: 'add', parentId: '1', title })))
    await updateTodoItem({ operation: 'add', parentId: '1.1', title: 'Verify' })
    const before = await listTodoItems('1')
    await updateTodoItem({ operation: 'update', id: '1.2', status: 'completed' })
    expect(before[1].status).toBe('open')
    before[0].title = 'Edited by caller'
    expect((await listTodoItems()).map((item) => item.title)).toEqual(['Release', 'Cleanup'])
    expect((await listTodoItems('1')).map((item) => item.title)).toEqual(titles)
    expect(await listTodoItems('1', 'completed')).toEqual([{ id: '1.2', title: 'Change 2', description: '', status: 'completed' }])
    expect((await getTodoItem('1.1'))?.subItems).toEqual([{ id: '1.1.1', title: 'Verify' }])
    await expect(updateTodoItem({ operation: 'add', parentId: 'missing', title: 'No parent' })).rejects.toThrow(
      'Parent to-do item with id missing not found',
    )
    await expect(listTodoItems('missing')).rejects.toThrow('To-do item with id missing not found')
    await expect(getTodoItem('missing')).rejects.toThrow('To-do item with id missing not found')
    await expect(updateTodoItem({ operation: 'update', id: 'missing', title: 'Missing' })).rejects.toThrow(
      'To-do item with id missing not found',
    )
  })

  it('keeps concurrent in-memory writes distinct even for object property names', async () => {
    const { readMemory, updateMemory, listMemoryTopics } = getProvider()
    await Promise.all(['one', 'two', '__proto__', 'constructor'].map((name) => updateMemory('replace', name, name)))
    expect(await listMemoryTopics()).toEqual(['one', 'two', '__proto__', 'constructor'])
    expect(await readMemory('__proto__')).toBe('__proto__')
    await updateMemory('remove', 'constructor', undefined)
    expect(await readMemory('constructor')).toBeUndefined()
  })

  for (const backend of ['in-memory', 'sqlite'] as const) {
    it(`handles default and named memory topics with ${backend} storage`, async () => {
      const dir = await mkdtemp(join(tmpdir(), 'polka-provider-'))
      const store =
        backend === 'sqlite'
          ? new SQLiteMemoryStore({ enabled: true, type: 'sqlite', path: join(dir, 'memory.sqlite') }, 'global')
          : undefined
      try {
        const { readMemory, updateMemory, listMemoryTopics } = getProvider({ memoryStore: store })
        expect(await listMemoryTopics()).toEqual([])
        await updateMemory('append', undefined, 'original')
        await updateMemory('append', undefined, 'extra')
        await updateMemory('replace', 'test', 'other')
        expect(await readMemory()).toBe('original\nextra')
        expect(await readMemory('test')).toBe('other')
        expect((await listMemoryTopics()).sort()).toEqual([':default:', 'test'])
        await expect(updateMemory('append', 'test', '')).rejects.toThrow('Content is required')
        await expect(updateMemory('replace', 'test', undefined)).rejects.toThrow('Content is required')
        expect(await readMemory('test')).toBe('other')
        await updateMemory('remove', 'test', undefined)
        expect(await readMemory('test')).toBeUndefined()
        expect(await listMemoryTopics()).toEqual([':default:'])
      } finally {
        await store?.close()
        await rm(dir, { recursive: true, force: true })
      }
    })
  }

  describe('readBinaryFile', () => {
    it('allows project files and rejects sibling files reached directly or via symlinks', async () => {
      const root = await mkdtemp(join(tmpdir(), 'polka-binary-'))
      try {
        const cwd = join(root, 'project')
        const sibling = join(root, 'project-other')
        await mkdir(cwd)
        await mkdir(sibling)
        const inside = join(cwd, '..sample file.bin')
        const outside = join(sibling, 'sample.bin')
        await writeFile(inside, 'inside')
        await writeFile(outside, 'outside')

        const { readBinaryFile } = getProvider({ cwd })
        if (!readBinaryFile) throw new Error('readBinaryFile not defined')
        expect(await readBinaryFile(pathToFileURL(inside).href)).toEqual({
          base64Data: Buffer.from('inside').toString('base64'),
          mediaType: 'application/octet-stream',
        })
        await expect(readBinaryFile(pathToFileURL(outside).href)).rejects.toThrow('is restricted')
        const link = join(cwd, 'link.bin')
        await symlink(outside, link)
        await expect(readBinaryFile(pathToFileURL(link).href)).rejects.toThrow('is restricted')
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    })
  })
})
