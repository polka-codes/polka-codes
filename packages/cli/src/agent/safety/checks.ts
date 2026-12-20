import type { CliWorkflowContext, SafetyCheck, SafetyCheckResult, Task } from '../types'

type ExecuteCommand = CliWorkflowContext['tools']['executeCommand']
const criticalFiles = ['package.json', 'tsconfig.json', '.env', '.gitignore', 'yarn.lock', 'package-lock.json', 'bun.lock']

async function readGit(execute: ExecuteCommand, command: string): Promise<string | undefined> {
  try {
    const result = await execute({ command, shell: true })
    if (result.exitCode === 0) return result.stdout.trim()
  } catch {
    // The Git checks are advisory. An unavailable command produces a warning.
  }
}

function checkStatus(status: string | undefined): SafetyCheck {
  const name = 'uncommitted-changes'
  if (status === undefined) return { name, passed: false, action: 'warn', message: 'Could not check git status' }
  if (status) return { name, passed: false, action: 'warn', message: 'Repository has uncommitted changes before commit task' }
  return { name, passed: true, action: 'ignore', message: 'Repository is clean' }
}

function checkBranch(branch: string | undefined): SafetyCheck {
  const name = 'working-branch'
  if (branch === undefined) return { name, passed: false, action: 'warn', message: 'Could not determine current branch' }
  if (branch === 'main' || branch === 'master') {
    return {
      name,
      passed: false,
      action: 'warn',
      message: `Committing directly to ${branch} branch`,
      error: `Consider creating a feature branch instead of committing to ${branch}`,
    }
  }
  return { name, passed: true, action: 'ignore', message: `Working on branch: ${branch}` }
}

function checkFiles(task: Task): SafetyCheck {
  const name = 'critical-files'
  const files = task.files.filter((file) => criticalFiles.some((pattern) => file.includes(pattern))).join(', ')
  if (files)
    return { name, passed: false, action: 'warn', message: `Task affects critical files: ${files}`, error: `Critical files: ${files}` }
  return { name, passed: true, action: 'ignore', message: 'No critical files affected' }
}

export async function checkTasks(tasks: Task[], execute: ExecuteCommand): Promise<SafetyCheckResult> {
  const hasCommit = tasks.some((task) => task.type === 'commit')
  const status = hasCommit ? await readGit(execute, 'git status --porcelain') : undefined
  const branch = hasCommit ? await readGit(execute, 'git branch --show-current') : undefined
  const checks = tasks.flatMap((task) =>
    task.type === 'commit' ? [checkStatus(status), checkFiles(task), checkBranch(branch)] : [checkFiles(task)],
  )
  const failed = checks.filter((check) => !check.passed && check.action === 'block')
  const warnings = checks.filter((check) => !check.passed && check.action === 'warn')
  return { safe: failed.length === 0, checks, failed, warnings }
}
