import { expect, spyOn, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as api from '../api'
import { reviewCommand } from './review'

const cli = fileURLToPath(new URL('../index.ts', import.meta.url))

test('review enforces the budget using gateway charges, configured rates, or OpenAI list prices', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'review-budget-'))
  let model = 'gpt-5.6-sol'
  let reportedCost: number | undefined
  let reportTokenUsage = true
  const review = { overview: 'No actionable findings.', specificReviews: [] }
  let requests = 0
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch() {
      requests += 1
      const chunk = {
        id: 'fixture',
        model,
        choices: [{ index: 0, delta: { content: requests === 1 ? 'Review complete.' : JSON.stringify(review) }, finish_reason: null }],
      }
      const end = {
        ...chunk,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: reportTokenUsage ? { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100, cost: reportedCost } : undefined,
      }
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  })

  const run = async (budget: string, provider = 'openai-compatible') => {
    requests = 0
    const child = Bun.spawn([process.execPath, cli, 'review', '--json', '--range', 'HEAD', '--budget', budget], {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        POLKA_API_PROVIDER: provider,
        POLKA_MODEL: model,
        POLKA_BASE_URL: server.url.href,
        POLKA_API_KEY: 'test',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    return { code, stdout, stderr }
  }

  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir })
    git('init', '-q')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'initial')
    await writeFile(join(dir, 'counter.ts'), 'export const counter = 1\n')
    git('add', 'counter.ts')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Add counter')

    const withinBudget = await run('0.02')
    expect(withinBudget.code, withinBudget.stderr).toBe(0)
    expect(JSON.parse(withinBudget.stdout)).toEqual(review)
    expect(withinBudget.stderr).toContain('cost: $0.0160')
    expect(requests).toBe(2)

    model = 'openai/gpt-6.2-sol'
    const viaOpenRouter = await run('0.02', 'openrouter')
    expect(viaOpenRouter.code, viaOpenRouter.stderr).toBe(0)
    expect(JSON.parse(viaOpenRouter.stdout)).toEqual(review)
    expect(viaOpenRouter.stderr).toContain('cost: $0.0060')
    expect(requests).toBe(2)

    model = 'gpt-5.6-sol'
    const overBudget = await run('0.006')
    expect(overBudget.code).toBe(1)
    expect(overBudget.stdout).toBe('')
    expect(overBudget.stderr).toContain('quota exceeded')
    expect(requests).toBe(1)

    await writeFile(
      join(dir, '.polkacodes.yml'),
      `providers:
  openai-compatible:
    name: gateway.example
prices:
  openai-compatible:
    ${model}:
      inputPrice: 2
      outputPrice: 10
  gateway.example:
    ${model}:
      inputPrice: 1
`,
    )
    reportedCost = -1
    const withOverride = await run('0.006')
    expect(withOverride.code, withOverride.stderr).toBe(0)
    expect(JSON.parse(withOverride.stdout)).toEqual(review)
    expect(withOverride.stderr).toContain('cost: $0.0040')
    expect(requests).toBe(2)

    reportedCost = 0.01
    const billedOverBudget = await run('0.006')
    expect(billedOverBudget.code).toBe(1)
    expect(billedOverBudget.stderr).toContain('quota exceeded')
    expect(billedOverBudget.stderr).toContain('cost: $0.0100')
    expect(requests).toBe(1)

    model = 'gateway-only-model'
    reportedCost = 0
    const freeModel = await run('0.006')
    expect(freeModel.code, freeModel.stderr).toBe(0)
    expect(JSON.parse(freeModel.stdout)).toEqual(review)
    expect(freeModel.stderr).toContain('cost: $0.0000')
    expect(requests).toBe(2)

    model = 'gpt-5.6-sol'
    reportedCost = undefined
    reportTokenUsage = false
    const missingUsage = await run('0.02')
    expect(missingUsage.code).toBe(1)
    expect(missingUsage.stderr).toContain('Check that the endpoint reports streaming usage')
    expect(requests).toBe(1)

    model = 'openai/gpt-6.2-sol'
    const missingRouterUsage = await run('0.02', 'openrouter')
    expect(missingRouterUsage.code).toBe(1)
    expect(missingRouterUsage.stderr).toContain('Cost is unknown')
    expect(requests).toBe(1)
  } finally {
    server.stop(true)
    await rm(dir, { recursive: true, force: true })
  }
}, 30000)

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
