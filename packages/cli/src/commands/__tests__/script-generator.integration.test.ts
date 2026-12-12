import { expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readConfig } from '@polka-codes/cli-shared'

const cli = fileURLToPath(new URL('../../index.ts', import.meta.url))

test('init script registers runnable templates and preserves existing configuration', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'polka-init-script-'))
  const configPath = join(cwd, '.polkacodes.yml')
  const run = (...args: string[]) =>
    Bun.spawnSync([process.execPath, cli, '--yes', ...args], { cwd, env: { HOME: cwd, PATH: process.env.PATH } })
  try {
    await writeFile(configPath, '# Keep this comment\nmaxMessageCount: 50\n')
    for (const name of ["editor's-check", 'check-two']) {
      const created = run('init', 'script', name)
      expect(created.exitCode, created.stderr.toString()).toBe(0)
      expect(readConfig(configPath)?.scripts?.[name]).toMatchObject({ script: `.polka-scripts/${name}.ts` })
      const executed = run('run', name, '--', 'two words')
      expect(executed.exitCode, executed.stderr.toString()).toBe(0)
      expect(executed.stdout.toString()).toContain('two words')
    }
    expect(await readFile(configPath, 'utf8')).toContain('# Keep this comment')
    expect(readConfig(configPath)?.maxMessageCount).toBe(50)
    expect(Object.keys(readConfig(configPath)?.scripts ?? {})).toHaveLength(2)
    expect(run('init', 'script', 'check-two').exitCode).toBe(1)
    expect(run('init', 'script', 'nested/check').exitCode).toBe(1)

    const failed = run('init', 'script', 'requires-model', '-i', 'Print the current directory')
    expect(failed.exitCode).toBe(1)
    expect(await Bun.file(join(cwd, '.polka-scripts/requires-model.ts')).exists()).toBe(false)
    expect(readConfig(configPath)?.scripts?.['requires-model']).toBeUndefined()
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}, 15000)
