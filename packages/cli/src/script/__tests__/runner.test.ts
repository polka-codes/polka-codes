import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLogger } from '../../logger'
import { runScriptFile, ScriptTimeoutError } from '../runner'

const logger = createLogger({ verbose: -1 })
let projectRoot: string

beforeAll(async () => {
  projectRoot = await mkdtemp(join(tmpdir(), 'polka-runner-'))
})

afterAll(() => rm(projectRoot, { recursive: true, force: true }))

function run(file: string, timeout?: number) {
  return runScriptFile(file, ['--test'], { logger, projectRoot }, timeout)
}

test('loads scripts by relative and absolute path and returns the result of main', async () => {
  for (const name of ['test.ts', 'test.js', 'test.mjs', 'test.cjs']) {
    const path = join(projectRoot, name)
    const script = name.endsWith('.cjs') ? 'exports.main = args => args' : 'export function main(args) { return args }'
    await writeFile(path, script)
    expect(await run(name)).toEqual(['--test'])
    expect(await run(path)).toEqual(['--test'])
  }
})

test('rejects paths outside the project, missing files and non-script extensions before loading', async () => {
  await writeFile(join(projectRoot, 'script.yml'), 'name: test')
  await expect(run('sub/../../outside.ts')).rejects.toThrow('outside project directory')
  await expect(run(join(projectRoot, '..', 'sibling.ts'))).rejects.toThrow('outside project directory')
  await expect(run('missing.ts')).rejects.toThrow('Script file not found: missing.ts')
  await expect(run('script.yml')).rejects.toThrow('Script must be a .ts, .js, .mjs, or .cjs file')
})

test('reports a missing entry point with the expected main signature as the cause', async () => {
  await writeFile(join(projectRoot, 'invalid.ts'), 'export const main = 1')
  await expect(run('invalid.ts')).rejects.toMatchObject({
    message: 'Script execution failed: invalid.ts',
    cause: expect.objectContaining({ message: expect.stringContaining('main(args: string[], context: ScriptContext)') }),
  })
})

test('times out when loading the module or calling main never completes', async () => {
  await writeFile(join(projectRoot, 'load.mjs'), 'await new Promise(() => {})')
  await writeFile(join(projectRoot, 'call.mjs'), 'export function main() { return new Promise(() => {}) }')
  await expect(run('load.mjs', 50)).rejects.toThrow(ScriptTimeoutError)
  await expect(run('call.mjs', 50)).rejects.toThrow('Script execution timeout: call.mjs exceeded 50ms')
})
