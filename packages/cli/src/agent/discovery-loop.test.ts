import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const fixture = fileURLToPath(new URL('./test-fixtures/discovery-loop.ts', import.meta.url))
test.each(['build', 'typecheck', 'tests'])(
  'continuous discovery observes fresh %s failures once with unchanged HEAD',
  async (check) => {
    const dir = await mkdtemp(join(tmpdir(), 'discovery-loop-'))
    try {
      await writeFile(join(dir, 'source.txt'), 'broken')
      await writeFile(join(dir, 'build.ts'), "if ((await Bun.file('source.txt').text()) !== 'fixed') throw new Error('Broken source');")
      await writeFile(
        join(dir, 'check.test.ts'),
        check === 'tests'
          ? "import { expect, test } from 'bun:test'; console.log('Running project tests'); test('source is valid', async () => expect(await Bun.file('source.txt').text()).toBe('fixed'));"
          : "import { test } from 'bun:test'; test('passes', () => {});",
      )
      await writeFile(
        join(dir, 'package.json'),
        JSON.stringify({ scripts: { typecheck: 'true', build: 'true', [check]: 'bun build.ts', lint: 'true' } }),
      )
      execFileSync('git', ['init', '-q'], { cwd: dir })
      execFileSync('git', ['add', '--all'], { cwd: dir })
      execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial'], { cwd: dir })
      await mkdir(join(dir, '.polka/cache'), { recursive: true })
      const legacyCache = JSON.stringify({
        gitHead: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim(),
        timestamp: Date.now(),
        discoveredTasks: [],
      })
      await writeFile(join(dir, '.polka/cache/discovery-cache.json'), legacyCache)
      const child = Bun.spawn([process.execPath, fixture], { cwd: dir, stdout: 'pipe', stderr: 'pipe' })
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
      expect(stdout).toContain('FRESH_DISCOVERY_OK')
      expect(stdout.match(/Checking for build errors/g)).toHaveLength(3)
      expect(await readFile(join(dir, '.polka/cache/discovery-cache.json'), 'utf8')).toBe(legacyCache)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
  15000,
)

test('agent CLI honors the configured wait and cycle limit on a clean project', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-cli-schedule-'))
  try {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { typecheck: 'true', build: 'true', lint: 'true' } }))
    await writeFile(join(dir, 'clean.test.ts'), "import { test } from 'bun:test'; test('passes', () => {});")
    const configPath = join(dir, 'agent.json')
    await writeFile(
      configPath,
      JSON.stringify({ agent: { strategy: 'continuous-improvement', continuousImprovement: { maxCycles: 2, sleepTimeOnNoTasks: 25 } } }),
    )
    const cli = fileURLToPath(new URL('../index.ts', import.meta.url))
    const run = () =>
      Bun.spawnSync([process.execPath, cli, 'agent', '--config', configPath], {
        cwd: dir,
        timeout: 5000,
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          POLKA_API_PROVIDER: 'openai-compatible',
          POLKA_MODEL: 'test',
          POLKA_BASE_URL: 'http://127.0.0.1:1',
          POLKA_API_KEY: 'test',
        },
      })
    const child = run()
    const output = child.stdout.toString() + child.stderr.toString()
    expect(child.exitCode, output).toBe(0)
    expect(output.match(/No tasks discovered/g)).toHaveLength(2)
    expect(output.match(/Waiting 0\.025s before next iteration/g)).toHaveLength(1)
    expect(output).toContain('Loop stopped')

    await writeFile(configPath, JSON.stringify({ agent: { continuousImprovement: { maxCycles: -1 } } }))
    const invalid = run()
    expect(invalid.exitCode).toBe(1)
    const errors = invalid.stderr.toString()
    expect(errors.match(/Configuration validation failed/g)).toHaveLength(1)
    expect(errors).toContain('continuousImprovement.maxCycles')
    expect(invalid.stderr.toString()).not.toContain('Starting continuous improvement')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
