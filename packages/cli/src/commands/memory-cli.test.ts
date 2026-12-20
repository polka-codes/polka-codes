import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { MemoryEntry } from '@polka-codes/core'

async function invoke(dir: string, ...args: string[]) {
  const cli = fileURLToPath(new URL('../index.ts', import.meta.url))
  const child = Bun.spawn([process.execPath, cli, 'memory', ...args], {
    cwd: dir,
    env: { ...process.env, HOME: dir },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  return { code, stdout, stderr }
}

async function withMemoryCli(check: (dir: string, run: (...args: string[]) => Promise<string>) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'polka-memory-cli-'))
  try {
    const configDir = join(dir, '.config/polkacodes')
    await mkdir(configDir, { recursive: true })
    await writeFile(
      join(configDir, 'config.yml'),
      JSON.stringify({ memory: { enabled: true, type: 'sqlite', path: join(dir, 'memory.sqlite') } }),
    )
    await check(dir, async (...args) => {
      const { code, stdout, stderr } = await invoke(dir, ...args)
      if (code !== 0) throw new Error(stderr || stdout)
      return stdout
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('memory exports every entry and resolves duplicate and competing imports in the database', async () => {
  await withMemoryCli(async (dir, run) => {
    const entries = Array.from({ length: 1001 }, (_, index) => ({
      name: String(index).padStart(4, '0'),
      content: `record ${index}`,
      entry_type: 'note',
      priority: 'high',
      metadata: JSON.stringify({ index }),
      created_at: 101,
      updated_at: 102,
      last_accessed: 103,
    }))
    await writeFile(join(dir, 'first.json'), JSON.stringify([...entries, { ...entries[0], content: 'duplicate' }]))
    expect(await run('import', 'first.json')).toContain('Imported 1001 entries, skipped 1')
    expect(JSON.parse(await run('list', '--format', 'json'))).toHaveLength(1000)
    expect(JSON.parse(await run('list', '--format', 'json', '--limit', '1001'))).toHaveLength(1001)
    await run('export', '--output', 'export.json')
    const exported: MemoryEntry[] = JSON.parse(await readFile(join(dir, 'export.json'), 'utf8'))
    expect(exported.map(({ name }) => name)).toEqual(entries.map(({ name }) => name))
    expect(exported[0]).toMatchObject(entries[0])
    expect(exported.at(-1)).toMatchObject(entries[1000])

    await writeFile(
      join(dir, 'next.json'),
      JSON.stringify([
        { name: '1000', content: 'edited' },
        { name: 'shared', content: 'new' },
      ]),
    )
    const summaries = await Promise.all([run('import', 'next.json'), run('import', 'next.json')])
    expect(summaries.join('\n')).toContain('Imported 0 entries, skipped 2')
    expect(summaries.join('\n')).toContain('Imported 1 entries, skipped 1')
    expect((await run('read', '1000')).trim()).toContain('record 1000')
    expect(await run('import', 'next.json', '--merge')).toContain('Imported 2 entries, skipped 0')
    expect((await run('read', '1000')).trim()).toContain('edited')
  })
}, 20000)

test('memory filters by all tags, preserves metadata on rename and requires force to delete', async () => {
  await withMemoryCli(async (dir, run) => {
    expect(await run('list')).toContain('No entries found.')
    const entry = {
      name: 'original',
      content: 'Repair failed checks',
      entry_type: 'todo',
      tags: 'bug,urgent,cli',
      status: 'open',
      priority: 'high',
      metadata: '{"owner":"team"}',
      created_at: 101,
      updated_at: 102,
      last_accessed: 103,
    }
    const others = [
      { name: 'existing', content: 'Pending', tags: 'bug' },
      { name: 'unrelated', content: 'Separate task', tags: 'urgent' },
    ]
    await writeFile(join(dir, 'data.json'), JSON.stringify([entry, ...others]))
    await run('import', 'data.json')
    expect(await invoke(dir, 'rename', 'missing', 'new')).toMatchObject({ code: 1, stderr: expect.stringContaining('"missing" not found') })
    expect(await invoke(dir, 'rename', 'original', 'existing')).toMatchObject({
      code: 1,
      stderr: expect.stringContaining('"existing" already exists'),
    })
    expect(await run('rename', 'original', 'renamed')).toContain('renamed from "original" to "renamed"')
    const results = JSON.parse(await run('list', '--tags', 'urgent,bug', '--format', 'json'))
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ ...entry, name: 'renamed' })
    expect(await invoke(dir, 'read', 'original')).toMatchObject({ code: 1, stderr: expect.stringContaining('"original" not found') })
    expect(await invoke(dir, 'delete', 'renamed')).toMatchObject({ code: 1, stdout: expect.stringContaining('--force') })
    expect(JSON.parse(await run('read', 'renamed', '--format', 'json'))).toEqual({ name: 'renamed', content: entry.content })
    expect(await run('delete', 'renamed', '--force')).toContain('"renamed" deleted')
    const status = await run('status')
    expect(status).toContain(`Database: ${join(dir, 'memory.sqlite')}`)
    expect(status).toContain('Total entries: 2')
    expect(JSON.parse(await run('list', '--sort-by', 'name', '--sort-order', 'asc', '--format', 'json'))).toMatchObject(others)
  })
}, 20000)

test('rename preserves identity and matches the exact stored name, including whitespace', async () => {
  await withMemoryCli(async (dir, run) => {
    const data = [
      { name: 'topic', content: 'plain' },
      { name: ' topic ', content: 'padded' },
    ]
    await writeFile(join(dir, 'data.json'), JSON.stringify(data))
    await run('import', 'data.json')
    const list = async (): Promise<MemoryEntry[]> => JSON.parse(await run('list', '--format', 'json'))
    const before = (await list()).find((entry) => entry.name === ' topic ')
    if (!before) throw new Error('Missing imported topic with surrounding spaces')
    await run('rename', ' topic ', 'renamed')
    expect(await list()).toContainEqual({ ...before, name: 'renamed' })
    expect((await run('read', 'topic')).trim()).toBe('plain')
    expect(await invoke(dir, 'rename', 'topic', '')).toMatchObject({ code: 1 })
    expect((await run('read', 'topic')).trim()).toBe('plain')
  })
}, 20000)

test('a global rename neither copies nor conflicts with a project topic of the same name', async () => {
  await withMemoryCli(async (dir, run) => {
    const project = join(dir, 'project')
    await mkdir(project)
    await writeFile(join(project, 'package.json'), '{}')
    await writeFile(join(dir, 'project.json'), JSON.stringify([{ name: 'shared', content: 'project' }]))
    await run('import', join(dir, 'project.json'), '--base-dir', project)

    expect(await invoke(dir, 'rename', 'shared', 'copy')).toMatchObject({ code: 1, stderr: expect.stringContaining('"shared" not found') })
    await writeFile(join(dir, 'global.json'), JSON.stringify([{ name: 'global', content: 'global' }]))
    await run('import', 'global.json')
    await run('rename', 'global', 'shared')
    expect((await run('read', 'shared')).trim()).toBe('global')
    expect((await run('read', 'shared', '--base-dir', project)).trim()).toBe('project')
  })
}, 20000)

test('memory import reports malformed files and skips bad records without losing valid ones', async () => {
  await withMemoryCli(async (dir, run) => {
    const path = join(dir, 'input.json')
    await writeFile(path, '{oops')
    expect(await invoke(dir, 'import', path)).toMatchObject({ code: 1, stderr: expect.stringContaining('Failed to parse JSON') })
    await writeFile(path, '{}')
    expect(await invoke(dir, 'import', path)).toMatchObject({ code: 1, stderr: expect.stringContaining('Expected an array') })
    await writeFile(
      path,
      JSON.stringify([
        null,
        { name: null, content: 'No topic' },
        { name: 'bad', content: 123 },
        { name: 'kept', content: 'Keep this', entry_type: 123, status: false, tags: ['bug'], priority: 'unexpected' },
      ]),
    )
    const { code, stdout, stderr } = await invoke(dir, 'import', path)
    expect(code).toBe(0)
    expect(stdout).toContain('Imported 1 entries, skipped 3 entries.')
    expect(stderr).toContain('not an object')
    expect(stderr).toContain('missing or invalid name')
    expect(stderr).toContain('Skipping entry "bad": missing or invalid content')
    expect(stderr).toContain('Entry "kept" has invalid priority "unexpected"')
    expect(JSON.parse(await run('list', '--format', 'json'))).toMatchObject([
      { name: 'kept', content: 'Keep this', entry_type: 'note', status: null, tags: null, priority: null },
    ])
  })
}, 20000)
