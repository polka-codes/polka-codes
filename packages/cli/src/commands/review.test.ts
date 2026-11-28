import { expect, spyOn, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as api from '../api'
import { reviewCommand } from './review'

const cli = fileURLToPath(new URL('../index.ts', import.meta.url))

test('review CLI distinguishes empty and invalid ranges and rejects malformed counts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'review-cli-'))
  const run = (...args: string[]) =>
    Bun.spawnSync([process.execPath, cli, 'review', '--json', ...args], {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        POLKA_API_PROVIDER: 'openai-compatible',
        POLKA_MODEL: 'test',
        POLKA_BASE_URL: 'http://127.0.0.1:1',
        POLKA_API_KEY: 'test',
      },
    })
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir })
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'initial'], {
      cwd: dir,
    })

    const empty = run('--range', 'HEAD..HEAD', '--loop')
    expect(empty.exitCode, empty.stderr.toString()).toBe(0)
    expect(JSON.parse(empty.stdout.toString())).toEqual({ overview: "No changes to review in range 'HEAD..HEAD'.", specificReviews: [] })

    const invalid = run('--range', 'missing..HEAD')
    expect(invalid.exitCode).toBe(1)
    expect(invalid.stdout.toString()).toBe('')
    expect(invalid.stderr.toString()).toContain("Could not list changes for 'missing..HEAD'")

    for (const [flag, value] of [
      ['--pr', '3oops'],
      ['--loop', '2.5'],
    ]) {
      const result = run(flag, value, '--help')
      expect(result.exitCode).toBe(1)
      expect(result.stderr.toString()).toContain('Must be a positive integer.')
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('review stops iterating when applying feedback fails', async () => {
  const review = spyOn(api, 'reviewCode').mockResolvedValue({
    overview: 'One finding',
    specificReviews: [{ file: 'counter.ts', lines: 'L2', review: 'Increment the counter.' }],
  })
  const apply = spyOn(api, 'code').mockResolvedValue({ success: false, reason: 'Could not update counter.ts', summaries: [] })
  const previousExitCode = process.exitCode
  try {
    await reviewCommand.parseAsync(['--loop', '3'], { from: 'user' })
    expect(review).toHaveBeenCalledTimes(1)
    expect(apply).toHaveBeenCalledTimes(1)
    expect(apply.mock.calls[0][0].task).toContain('Increment the counter.')
    expect(process.exitCode).toBe(1)
  } finally {
    process.exitCode = previousExitCode ?? 0
    apply.mockRestore()
    review.mockRestore()
  }
})
