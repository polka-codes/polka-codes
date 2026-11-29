import { Priority, type Task } from './types'

export class TaskPrioritizer {
  #successfulTasksByFile = new Map<string, number>()

  prioritizeTasks(tasks: Task[]): Task[] {
    const tasksById = new Map(tasks.map((task) => [task.id, task]))
    const blockingTaskIds = new Set(tasks.filter((task) => task.status !== 'completed').flatMap((task) => task.dependencies))
    const now = Date.now()

    return tasks
      .map((task) => {
        let priority = task.priority

        const blocked = task.dependencies.some((id) => {
          const dependency = tasksById.get(id)
          return dependency && dependency.status !== 'completed'
        })
        if (blocked) priority -= 150
        if (blockingTaskIds.has(task.id)) priority += 100
        if (task.files.some((file) => (this.#successfulTasksByFile.get(file) ?? 0) > 5)) priority += 150

        const ageInDays = (now - task.createdAt) / 86_400_000
        if (ageInDays > 1) priority += Math.min(Math.floor(ageInDays) * 50, 150)
        if (task.retryCount > 0) priority += Math.min(task.retryCount * 100, 300)

        return { ...task, priority: Math.max(Priority.TRIVIAL, Math.min(Priority.CRITICAL, priority)) }
      })
      .sort((a, b) => b.priority - a.priority)
  }

  recordSuccess(task: Task): void {
    for (const file of task.files) {
      this.#successfulTasksByFile.set(file, (this.#successfulTasksByFile.get(file) ?? 0) + 1)
    }
  }
}
