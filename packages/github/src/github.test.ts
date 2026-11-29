import { describe, expect, test } from 'bun:test'
import { Octokit } from '@octokit/core'
import { fetchIssue, fetchPR } from './github'

test('keeps each review comment and shows a shared hunk once per file', async () => {
  const hunk = '@@ -1 +1 @@'
  const author = { login: 'reviewer' }
  const createdAt = '2026-01-01T00:00:00Z'
  const comments = [
    { path: 'one.ts', body: 'First observation' },
    { path: 'one.ts', body: 'Follow-up observation' },
    { path: 'two.ts', body: 'Different file' },
    { path: 'two.ts', body: 'Outdated observation', outdated: true },
  ].map((comment) => ({ author, createdAt, diffHunk: hunk, ...comment }))
  const requests: Request[] = []
  const octokit = new Octokit({
    baseUrl: 'https://github.example.test/api/v3',
    request: {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        requests.push(request)
        if (request.method === 'GET') return new Response('pull request diff')
        return Response.json({
          data: {
            repository: {
              pullRequest: {
                number: 3,
                title: 'Improve output',
                body: 'PR body',
                reviews: { totalCount: 1, nodes: [{ author, createdAt, body: 'Review body', comments: { nodes: comments } }] },
              },
            },
          },
        })
      },
    },
  })

  const output = await fetchPR({ octokit, owner: 'owner', repo: 'repo', prNumber: 3 })

  expect(requests[1]?.url).toBe('https://github.example.test/api/v3/repos/owner/repo/pulls/3')
  expect(requests[1]?.headers.get('accept')).toBe('application/vnd.github.v3.diff')
  expect(output).toContain('pull request diff')
  expect(output.match(/@@ -1 \+1 @@/g)).toHaveLength(2)
  expect(output).toContain('Diff (one.ts)')
  expect(output).toContain('Diff (two.ts)')
  expect(output).toContain('Follow-up observation')
  expect(output).not.toContain('Outdated observation')
})

describe.skipIf(!process.env.GITHUB_TOKEN)('github', () => {
  test('fetchIssue', async () => {
    const octokit = new Octokit({
      auth: process.env.GITHUB_TOKEN,
    })
    const issue = await fetchIssue({ octokit, owner: 'polka-codes', repo: 'action', issueNumber: 1 })

    // Verify the issue was fetched successfully
    expect(issue).toBeDefined()
    expect(typeof issue).toBe('string')
    expect(issue).toContain('#1:')
    expect(issue).toBeTruthy()
  })

  test('fetchPR', async () => {
    const octokit = new Octokit({
      auth: process.env.GITHUB_TOKEN,
    })
    const pr = await fetchPR({ octokit, owner: 'polka-codes', repo: 'polka-codes', prNumber: 95 })

    // Verify the PR was fetched successfully
    expect(pr).toBeDefined()
    expect(typeof pr).toBe('string')
    expect(pr).toContain('#95:')
    expect(pr).toContain('Diff')
    expect(pr).toBeTruthy()
  })
})
