import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('another CLI can import core and run the scripting API without losing control of its process', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'polka-host-'))
  try {
    const host = join(import.meta.dirname, '../../../scripts/fixtures/host-cli.mjs')
    const result = Bun.spawnSync([process.execPath, host, '--host-only', 'src/index.ts'], {
      cwd,
      env: { HOME: cwd, PATH: process.env.PATH, POLKA_BASE_URL: 'http://127.0.0.1:1' },
    })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    expect(result.stderr.toString()).toBe('')
    expect(result.stdout.toString()).toBe('host completed\n')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})
