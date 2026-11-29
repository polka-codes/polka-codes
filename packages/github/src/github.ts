import type { Octokit } from '@octokit/core'
import { processBody } from './processBody'
import fetchIssueQuery from './queries/fetchIssue.gql'
import fetchPRQuery from './queries/fetchPR.gql'
import type { FetchIssueQuery, FetchPrQuery } from './types/github-types'

type RepositoryParams = {
  octokit: Octokit
  owner: string
  repo: string
}

type Comment = {
  author?: { login: string } | null
  body: string
  createdAt: string
  minimizedReason?: string | null
}

function byline({ author, createdAt }: Comment): string {
  return `${createdAt} @${author?.login ?? 'unknown'}:`
}

async function formatComments(comments?: { totalCount: number; nodes?: Array<Comment | null> | null } | null): Promise<string> {
  if (!comments?.nodes) return ''
  const skipped = comments.totalCount - comments.nodes.length
  let text = skipped > 0 ? `${skipped} comment${skipped === 1 ? '' : 's'} skipped\n` : ''
  for (const comment of comments.nodes) {
    if (!comment || comment.minimizedReason) continue
    const commentBody = await processBody(comment.body)
    if (!commentBody.trim()) continue
    text += `${byline(comment)}
${commentBody}
========================
`
  }
  return text ? `\n============ Comments ============\n${text}` : ''
}

export async function fetchIssue({ octokit, owner, repo, issueNumber }: RepositoryParams & { issueNumber: number }) {
  const resp = await octokit.graphql<FetchIssueQuery>(fetchIssueQuery, { owner, repo, issueNumber })
  const issue = resp.repository?.issue
  if (!issue) throw new Error('Issue not found')
  const body = await processBody(issue.body)
  return `#${issue.number}: ${issue.title}\n${body}\n${await formatComments(issue.comments)}`
}

export async function fetchPR({ octokit, owner, repo, prNumber }: RepositoryParams & { prNumber: number }) {
  const resp = await octokit.graphql<FetchPrQuery>(fetchPRQuery, { owner, repo, prNumber })
  const pr = resp.repository?.pullRequest
  if (!pr) {
    throw new Error('PR not found')
  }

  const diff = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
    owner,
    repo,
    pull_number: prNumber,
    headers: {
      accept: 'application/vnd.github.v3.diff',
    },
  })

  const prBody = await processBody(pr.body)

  let text = `#${pr.number}: ${pr.title}
${prBody}
============ Diff ============
${diff.data}
`

  text += await formatComments(pr.comments)

  const reviews = pr.reviews?.nodes

  if (reviews && reviews.length > 0) {
    const totalCount = pr.reviews?.totalCount ?? 0
    const skipped = totalCount - reviews.length

    text += '\n============ Reviews ============\n'
    if (skipped > 0) {
      text += `${skipped} review${skipped > 1 ? 's' : ''} skipped\n`
    }

    for (const review of reviews) {
      if (!review) {
        continue
      }

      const reviewBody = await processBody(review.body)

      text += `${byline(review)}
${reviewBody}
`
      const reviewComments = review.comments?.nodes
      if (reviewComments && reviewComments.length > 0) {
        text += '\n------------ Review Comments ------------\n'

        let previousComment: NonNullable<(typeof reviewComments)[number]> | undefined

        for (const comment of reviewComments) {
          if (!comment) {
            continue
          }
          if (comment.minimizedReason || comment.outdated) {
            continue
          }
          const commentBody = await processBody(comment.body)

          text += `${byline(comment)}\n`
          if (!previousComment || comment.path !== previousComment.path || comment.diffHunk !== previousComment.diffHunk) {
            text += `Diff (${comment.path}):\n${comment.diffHunk}\nComment:\n`
          }
          text += `${commentBody}\n-----------------------\n`
          previousComment = comment
        }
      }
    }

    text += '========================\n'
  }

  return text
}
