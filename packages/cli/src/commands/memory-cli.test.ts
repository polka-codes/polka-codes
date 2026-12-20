import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { MemoryEntry } from '@polka-codes/core'

test('memory exports every entry and resolves duplicate and competing imports in the database', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'polka-memory-cli-'))
  const cli = fileURLToPath(new URL('../index.ts', import.meta.url))
  const run = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, cli, 'memory', ...args], {
      cwd: dir,
      env: { ...process.env, HOME: dir },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    if (code !== 0) throw new Error(stderr || stdout)
    return stdout
  }
  try {
    const configDir = join(dir, '.config/polkacodes')
    await mkdir(configDir, { recursive: true })
    await writeFile(
      join(configDir, 'config.yml'),
      JSON.stringify({ memory: { enabled: true, type: 'sqlite', path: join(dir, 'memory.sqlite') } }),
    )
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
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 20000)
