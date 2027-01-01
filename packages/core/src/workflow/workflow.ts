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

type StepArguments<T> = [() => Promise<T>] | [StepOptions, () => Promise<T>]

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

async function directStep<T>(_name: string, ...args: StepArguments<T>): Promise<T> {
  const run = args.length === 1 ? args[0] : args[1]
  return run()
}

export function createContext<TTools extends ToolRegistry>(
  tools: WorkflowTools<TTools>,
  step: StepFn = directStep,
  logger: Logger = silentLogger,
): BaseWorkflowContext<TTools> {
  return { step, logger, tools }
}

async function runStep<T>(args: StepArguments<T>, signal?: AbortSignal): Promise<T> {
  const run = args.length === 1 ? args[0] : args[1]
  const retries = args.length === 1 ? 0 : (args[0].retry ?? 0)
  for (let attempt = 0; ; attempt++) {
    try {
      return await run()
    } catch (error) {
      signal?.throwIfAborted()
      if (!(attempt < retries)) throw error
    }
  }
}

export const makeStepFn = (signal?: AbortSignal): StepFn => {
  const results = new Map<string, Promise<unknown>>()
  const ancestry = new AsyncLocalStorage<readonly string[]>()

  return async <T>(name: string, ...args: StepArguments<T>): Promise<T> => {
    signal?.throwIfAborted()
    const path = [...(ancestry.getStore() ?? []), name]
    const key = JSON.stringify(path)
    let result = results.get(key) as Promise<T> | undefined
    if (!result) {
      result = ancestry
        .run(path, () => runStep(args, signal))
        .catch((error) => {
          results.delete(key)
          throw error
        })
      results.set(key, result)
    }
    const value = await result
    signal?.throwIfAborted()
    return value
  }
}
