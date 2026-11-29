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

export class StateCorruptionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(`Agent state corrupted: ${message}`, options)
    this.name = 'StateCorruptionError'
  }
}
