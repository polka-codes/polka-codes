import type { Logger } from '@polka-codes/core'
import { type Plan, Priority, type Task } from './types'

function resolveDependencies(tasks: Task[]): Task[] {
  const taskIds = new Set(tasks.map((task) => task.id))
  if (taskIds.size !== tasks.length) throw new Error('Task IDs must be unique.')

  return tasks.map((task) => {
    const dependencies = task.dependencies.map((dependency) => {
      if (taskIds.has(dependency)) return dependency
      const matches = tasks.filter((candidate) => candidate.title === dependency)
      if (matches.length !== 1) {
        const problem = matches.length === 0 ? 'Unknown' : 'Ambiguous'
        throw new Error(`${problem} prerequisite "${dependency}" for task "${task.title}".`)
      }
      return matches[0].id
    })
    return { ...task, dependencies: [...new Set(dependencies)] }
  })
}

function createExecutionPhases(tasks: Task[]): string[][] {
  const phases: string[][] = []
  const scheduled = new Set<string>()
  while (scheduled.size < tasks.length) {
    const ready = tasks.filter((task) => !scheduled.has(task.id) && task.dependencies.every((id) => scheduled.has(id)))
    if (ready.length === 0) {
      const remaining = tasks
        .filter((task) => !scheduled.has(task.id))
        .map((task) => `${task.title} (deps: ${task.dependencies.join(', ')})`)
      throw new Error(`Circular dependency detected or missing dependencies. Remaining tasks: ${remaining.join(', ')}`)
    }

    const phase = ready.map((task) => task.id)
    phases.push(phase)
    for (const id of phase) scheduled.add(id)
  }
  return phases
}

function identifyRisks(tasks: Task[]): string[] {
  const risks: string[] = []
  for (const task of tasks) {
    if (task.dependencies.length > 5) {
      risks.push(`Task "${task.title}" has ${task.dependencies.length} dependencies - could become blocked`)
    }
  }

  const longTasks = tasks.filter((task) => task.estimatedTime > 120)
  if (longTasks.length > 0) {
    risks.push(`${longTasks.length} tasks have long estimated time (>2 hours)`)
  }

  const riskyTasks = tasks.filter((task) => task.priority >= Priority.HIGH && task.complexity === 'high')
  if (riskyTasks.length > 0) {
    risks.push(`${riskyTasks.length} high-priority, high-complexity tasks`)
  }

  const fileHeavyTasks = tasks.filter((task) => task.files.length > 10)
  if (fileHeavyTasks.length > 0) {
    risks.push(`${fileHeavyTasks.length} tasks affect >10 files - potential for merge conflicts`)
  }

  const criticalTasks = tasks.filter((task) => task.priority === Priority.CRITICAL)
  if (criticalTasks.length > 3) {
    risks.push(`${criticalTasks.length} critical-priority tasks - consider prioritizing`)
  }

  return risks
}

function formatPlan(goal: string, tasks: Task[], phases: string[][]): string {
  const counts = new Map<Task['type'], number>()
  const titles = new Map<string, string>()
  for (const task of tasks) {
    counts.set(task.type, (counts.get(task.type) ?? 0) + 1)
    titles.set(task.id, task.title)
  }

  const lines = [
    `**Goal:** ${goal}`,
    '',
    `**Overview:** This goal will be achieved through ${tasks.length} tasks organized into logical phases.`,
    '',
    '**Task Breakdown:**',
  ]
  for (const [type, count] of counts) {
    lines.push(`- ${count} ${type} task(s)`)
  }

  lines.push('', `**Execution:** ${phases.length} phases`)
  for (const [index, phase] of phases.entries()) {
    lines.push(`- Phase ${index + 1}: ${phase.map((id) => titles.get(id)).join(', ')}`)
  }
  return lines.join('\n')
}

export function createPlan(goal: string, tasks: Task[], logger: Logger): Plan {
  logger.info(`[Planner] Creating plan with ${tasks.length} tasks`)
  const resolvedTasks = resolveDependencies(tasks)
  const executionOrder = createExecutionPhases(resolvedTasks)
  const dependencies = Object.fromEntries(
    resolvedTasks.filter((task) => task.dependencies.length > 0).map((task) => [task.id, task.dependencies]),
  )

  return {
    goal,
    highLevelPlan: formatPlan(goal, resolvedTasks, executionOrder),
    tasks: resolvedTasks,
    executionOrder,
    estimatedTime: resolvedTasks.reduce((sum, task) => sum + task.estimatedTime, 0),
    risks: identifyRisks(resolvedTasks),
    dependencies,
  }
}
