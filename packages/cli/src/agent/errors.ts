export class TaskExecutionError extends Error {
  constructor(taskId: string, message: string) {
    super(`Task ${taskId} failed: ${message}`)
    this.name = 'TaskExecutionError'
  }
}

export class WorkflowInvocationError extends Error {
  constructor(workflow: string, message: string, options?: ErrorOptions) {
    super(`Workflow ${workflow} failed: ${message}`, options)
    this.name = 'WorkflowInvocationError'
  }
}
