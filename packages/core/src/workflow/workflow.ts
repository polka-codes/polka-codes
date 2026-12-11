import { AsyncLocalStorage } from 'node:async_hooks'

export interface Logger {
  debug: (...args: any[]) => void
  info: (...args: any[]) => void
  warn: (...args: any[]) => void
  error: (...args: any[]) => void
}

export type ToolSignature<I, O> = {
  input: I
  output: O
}

export type ToolRegistry = Record<string, ToolSignature<any, any>>

export type WorkflowTools<TTools extends ToolRegistry> = {
  [K in keyof TTools]: (input: TTools[K]['input']) => Promise<TTools[K]['output']>
}

export type StepOptions = {
  retry?: number
}

export interface StepFn {
  <T>(name: string, fn: () => Promise<T>): Promise<T>
  <T>(name: string, options: StepOptions, fn: () => Promise<T>): Promise<T>
}

export interface BaseWorkflowContext<TTools extends ToolRegistry> {
  /** Project directory for workflows running against a local filesystem. */
  cwd?: string
  signal?: AbortSignal
  step: StepFn
  logger: Logger
  tools: WorkflowTools<TTools>
}

export type WorkflowFn<
  TInput,
  TOutput,
  TTools extends ToolRegistry,
  TContext extends BaseWorkflowContext<TTools> = BaseWorkflowContext<TTools>,
> = (input: TInput, context: TContext) => Promise<TOutput>

// Create a default silent logger
const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

export function createContext<TTools extends ToolRegistry>(
  tools: WorkflowTools<TTools>,
  stepFn?: StepFn,
  logger: Logger = silentLogger,
): BaseWorkflowContext<TTools> {
  if (!stepFn) {
    // simple default step function
    stepFn = async <T>(_name: string, arg2: (() => Promise<T>) | StepOptions, arg3?: StepOptions | (() => Promise<T>)) => {
      const fn = typeof arg2 === 'function' ? arg2 : (arg3 as () => Promise<T>)
      return fn()
    }
  }

  return { step: stepFn, logger, tools }
}

export const makeStepFn = (): StepFn => {
  const results = new Map<string, Promise<unknown>>()
  const ancestry = new AsyncLocalStorage<readonly string[]>()

  return async <T>(name: string, ...args: [() => Promise<T>] | [StepOptions, () => Promise<T>]): Promise<T> => {
    const path = [...(ancestry.getStore() ?? []), name]
    const key = JSON.stringify(path)
    const cached = results.get(key)
    if (cached) return cached as Promise<T>

    const run = args.length === 1 ? args[0] : args[1]
    const retries = args.length === 1 ? 0 : (args[0].retry ?? 0)
    const result = ancestry.run(path, async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await run()
        } catch (error) {
          if (!(attempt < retries)) throw error
        }
      }
    })
    results.set(key, result)
    try {
      return await result
    } catch (error) {
      results.delete(key)
      throw error
    }
  }
}
