import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readConfig } from '@polka-codes/cli-shared'

const cli = fileURLToPath(new URL('../../index.ts', import.meta.url))
let project: string

beforeAll(async () => {
  project = await realpath(await mkdtemp(join(tmpdir(), 'polka scripts-')))
  await writeFile(
    join(project, 'scripts.yml'),
    `scripts:
  simple: bun echo.ts
  failure: {command: exit 7, description: Failed check}
  inspect: {workflow: inspect.yml, description: Inspect files}
  record:
    script: "record #1.ts"
    description: Record arguments
    permissions: {fs: write, network: false, subprocess: false}
    timeout: 60000
    memory: 512
  broken: {script: broken.ts}
`,
  )
  await writeFile(
    join(project, 'record #1.ts'),
    `import { writeFile } from 'node:fs/promises'
     import type { ScriptContext } from '@polka-codes/cli'
     export async function main(args: string[], { logger, projectRoot }: ScriptContext) {
       logger.info('Recording arguments')
       await writeFile('result.json', JSON.stringify({ args, projectRoot }))
     }`,
  )
  await writeFile(join(project, 'echo.ts'), 'console.log(JSON.stringify(process.argv.slice(2)))')
  await writeFile(join(project, 'broken.ts'), 'export function main() { throw new Error("Fixture error") }')
})

afterAll(() => rm(project, { recursive: true, force: true }))

function runCli(...args: string[]) {
  const child = Bun.spawnSync([process.execPath, cli, '-d', relative(process.cwd(), project), '--yes', ...args], {
    env: { HOME: project, PATH: process.env.PATH },
  })
  return { code: child.exitCode, stdout: child.stdout.toString(), stderr: child.stderr.toString() }
}

function run(...args: string[]) {
  return runCli('--config', 'scripts.yml', ...args)
}

test('explains how to add scripts when the section is missing or empty', async () => {
  await writeFile(join(project, 'empty.yml'), 'scripts: {}\n')
  for (const options of [[], ['--config', 'empty.yml']]) {
    const result = runCli(...options, 'run')
    expect(result.code).toBe(0)
    expect(result.stderr).toContain('No custom scripts configured.')
    expect(result.stderr).toContain('.polkacodes.yml')
  }
})

test('lists all configured script kinds and keeps metadata from a named config', () => {
  expect(readConfig(join(project, 'scripts.yml')).scripts?.record).toMatchObject({
    permissions: { fs: 'write', network: false, subprocess: false },
    timeout: 60000,
    memory: 512,
  })
  const result = run('run', '--list')
  expect(result.code).toBe(0)
  expect(result.stderr).toContain('📜 simple')
  expect(result.stderr).toContain('💻 failure - Failed check')
  expect(result.stderr).toContain('🔄 inspect - Inspect files')
  expect(result.stderr).toContain('⚡ record - Record arguments')
  expect(run('run').stderr).toBe(result.stderr)
})

test('only resolves script names declared in the config', () => {
  expect(run('run', 'toString')).toMatchObject({ code: 1, stderr: expect.stringContaining("Script 'toString' not found") })
  expect(run('toString')).toMatchObject({ code: 1, stderr: expect.stringContaining("Unknown command 'toString'") })
})

test('rejects invalid script settings before running the module', async () => {
  await writeFile(
    join(project, 'invalid.yml'),
    `scripts:
  invalid: {script: "record #1.ts", permissions: {fs: invalid, network: maybe, subprocess: 1}}
  extra: {script: broken.ts, unknown: true}
  empty: {}
`,
  )
  const result = runCli('--config', 'invalid.yml', 'run', 'invalid')
  expect(result.code).toBe(1)
  for (const field of ['fs', 'network', 'subprocess', 'unknown', 'empty']) {
    expect(result.stderr).toContain(`"${field}"`)
  }
  expect(result.stderr).not.toContain('Recording arguments')
})

test('runs scripts in the configured project with the original arguments and logger', async () => {
  const args = ['--label', 'two words', "editor's", '--quoted="value"', '🚀']
  const result = run('run', 'record', '--args', 'first', 'next', '--', ...args)
  expect(result.code, result.stderr).toBe(0)
  expect(result.stderr).toContain('Script permissions are currently advisory only')
  expect(result.stderr).toContain('Recording arguments')
  const readResult = async () => JSON.parse(await readFile(join(project, 'result.json'), 'utf8'))
  expect(await readResult()).toEqual({ args: ['first', 'next', ...args], projectRoot: project })
  expect(run('record').code).toBe(0)
  expect(await readResult()).toEqual({ args: [], projectRoot: project })
  const shell = run('run', 'simple', '--', 'two words', "editor's")
  expect(shell.code, shell.stderr).toBe(0)
  expect(JSON.parse(shell.stdout)).toEqual(['two words', "editor's"])
})

test('explicit and shorthand script commands report shell and module failures', () => {
  for (const prefix of [['run'], []]) {
    expect(run(...prefix, 'failure')).toMatchObject({ code: 1, stderr: expect.stringContaining('exit code 7') })
    const broken = run(...prefix, 'broken')
    expect(broken.code).toBe(1)
    expect(broken.stderr).toContain('Fixture error')
    expect(broken.stderr).toContain('Run with --verbose')
  }
})
