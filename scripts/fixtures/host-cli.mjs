import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'

assert.equal(process.argv[2], '--host-only')
const entry = process.argv[3]
// The host may not have optional tools such as ripgrep installed.
process.env.PATH = ''
writeFileSync('.env', 'POLKA_IMPORT_TEST=loaded\n')
globalThis.AI_SDK_LOG_WARNINGS = true
const state = () => ({
  argv: [...process.argv],
  cwd: process.cwd(),
  exitCode: process.exitCode,
  warnings: globalThis.AI_SDK_LOG_WARNINGS,
  dotenv: process.env.POLKA_IMPORT_TEST,
  listeners: ['SIGINT', 'SIGTERM', 'uncaughtException', 'unhandledRejection'].map((event) => process.listeners(event)),
})
const before = state()
const core = await import(`../../packages/core/${entry}`)
assert.equal(typeof core.agentWorkflow, 'function')
assert.deepEqual(state(), before)
const api = await import(`../../packages/cli/${entry}`)
assert.equal(typeof api.code, 'function')
assert.equal('main' in api, false)
assert.deepEqual(state(), before)

mkdirSync('project')
writeFileSync("project/host's config.yml", 'scripts:\n  check: {script: check.mjs}\nretryCount: 0\n')
writeFileSync(
  'project/check.mjs',
  `
  import { writeFileSync } from 'node:fs'
  export function main() {
    console.log('check output')
    console.error('check diagnostics')
    writeFileSync('checked', 'ok')
  }
`,
)
const options = {
  baseDir: 'project',
  config: "host's config.yml",
  silent: true,
  interactive: false,
  apiProvider: 'deepseek',
  model: 'deepseek-chat',
  apiKey: 'fixture',
}
const invalid = await api.code({ ...options, task: 'Invalid budget', budget: -1 })
assert.equal(invalid.errorType, 'configuration')
assert.equal((await api.fix(options))?.success, true)
assert.equal(readFileSync('project/checked', 'utf8'), 'ok')
assert.deepEqual(state(), before)
console.log('host completed')
