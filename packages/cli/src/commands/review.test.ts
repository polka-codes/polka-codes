import { expect, spyOn, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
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

test('local branch review works without GitHub CLI', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'review-without-gh-'))
  try {
    const git = Bun.which('git')
    if (!git) throw new Error('Git is required for this test')
    const bin = join(dir, 'bin')
    await mkdir(bin)
    await symlink(git, join(bin, 'git'))
    const cwd = join(dir, 'repo')
    await mkdir(cwd)
    execFileSync(git, ['init', '-qb', 'main'], { cwd })
    execFileSync(git, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'initial'], { cwd })
    const result = Bun.spawnSync([process.execPath, cli, 'review', '--json'], {
      cwd,
      env: {
        PATH: bin,
        HOME: dir,
        POLKA_API_PROVIDER: 'openai-compatible',
        POLKA_MODEL: 'test',
        POLKA_BASE_URL: 'http://127.0.0.1:1',
        POLKA_API_KEY: 'test',
      },
    })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    expect(JSON.parse(result.stdout.toString()).overview).toContain("default branch ('main')")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('review stops iterating when applying feedback fails', async () => {
  const review = spyOn(api, 'reviewCode').mockImplementation(async (options) => {
    options?.onFollowUp?.({ base: 'original-base', pullRequestDescription: 'Fix the API contract.' })
    return {
      overview: 'One finding',
      specificReviews: [{ file: 'counter.ts', lines: 'L2', review: 'Increment the counter.' }],
    }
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

test('review rechecks the worktree against the original PR base before applying another fix', async () => {
  const finding = { overview: 'One finding', specificReviews: [{ file: 'deleted file.ts', lines: 'L2', review: 'Fix the caller.' }] }
  const review = spyOn(api, 'reviewCode')
    .mockImplementationOnce(async (options) => {
      options?.onFollowUp?.({ base: 'original-base', pullRequestDescription: 'Fix the API contract.' })
      return finding
    })
    .mockResolvedValueOnce({ overview: 'No actionable findings.', specificReviews: [] })
  const apply = spyOn(api, 'code').mockResolvedValue({ success: true, summaries: ['Fixed.'] })
  try {
    await reviewCommand.parseAsync(['--pr', '17', '--loop', '2', 'deleted file.ts'], { from: 'user' })
    expect(review.mock.calls[0][0]).toMatchObject({ pr: 17, files: ['deleted file.ts'] })
    expect(review.mock.calls[1][0]).toMatchObject({
      followUp: { base: 'original-base', pullRequestDescription: 'Fix the API contract.' },
      files: ['deleted file.ts'],
    })
    expect(review.mock.calls[1][0]?.pr).toBeUndefined()
    expect(apply).toHaveBeenCalledTimes(1)
    expect(apply.mock.calls[0][0].interactive).toBe(false)
  } finally {
    reviewCommand.setOptionValue('pr', undefined)
    apply.mockRestore()
    review.mockRestore()
  }
})
