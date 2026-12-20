import { parse } from 'yaml'
import { z } from 'zod'
import { parseJsonFromMarkdown } from '../Agent/parseJsonFromMarkdown.js'
import type { FullToolInfo, ToolResponseResult } from '../tool.js'
import { type AgentToolRegistry, agentWorkflow } from './agent.workflow.js'
import { evaluateCondition } from './condition.js'
import {
  type ValidationResult,
  type WorkflowControlFlowStep,
  type WorkflowDefinition,
  type WorkflowFile,
  WorkflowFileSchema,
  type WorkflowStepDefinition,
} from './dynamic-types.js'
import { buildStructuredOutput } from './structured-output-contract.js'
import type { BaseWorkflowContext, Logger, StepFn, StepOptions, ToolRegistry, WorkflowFn, WorkflowTools } from './workflow.js'

/**
 * Maximum iterations for while loops to prevent infinite loops
 */
const MAX_WHILE_LOOP_ITERATIONS = 1000

function withStepScope<TContext extends { step: StepFn }>(context: TContext, scope: string): TContext {
  const step: StepFn = <T>(name: string, ...args: [() => Promise<T>] | [StepOptions, () => Promise<T>]) =>
    args.length === 1 ? context.step(`${scope}/${name}`, args[0]) : context.step(`${scope}/${name}`, args[0], args[1])
  return { ...context, step }
}

/**
 * JSON Schema type to Zod type mapping
 */
type JsonSchemaType = 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array' | 'null'

/**
 * JSON Schema enum values - can be string, number, or boolean
 */
type JsonSchemaEnum = (string | number | boolean)[]

export interface JsonSchema {
  type?: JsonSchemaType | JsonSchemaType[]
  enum?: JsonSchemaEnum
  properties?: Record<string, JsonSchema>
  required?: string[]
  items?: JsonSchema
  additionalProperties?: boolean | JsonSchema
  description?: string
  [key: string]: unknown // Allow additional JSON Schema fields
}

/**
 * Convert a JSON Schema to a Zod schema
 * Supports a subset of JSON SchemaDraft 7
 *
 * This is exported to allow reuse in other parts of the codebase that need to
 * convert JSON schemas to Zod schemas (e.g., MCP server tool schema conversion).
 */
export function convertJsonSchemaToZod(schema: JsonSchema): z.ZodTypeAny {
  const converted = convertJsonSchema(schema)
  return schema.description ? converted.describe(schema.description) : converted
}

function convertJsonSchema(schema: JsonSchema): z.ZodTypeAny {
  // Handle enum types
  if (schema.enum) {
    // JSON Schema enums can contain strings, numbers, or booleans
    // For non-string or mixed enums, use z.union with z.literal
    // For string-only enums, use z.enum for better performance
    const enumValues = schema.enum

    // Handle empty enum - no valid values
    if (enumValues.length === 0) {
      return z.never()
    }

    // Check if all values are strings
    if (enumValues.every((v) => typeof v === 'string')) {
      return z.enum(enumValues as [string, ...string[]])
    }

    // Mixed or non-string enums: use z.union with z.literal
    const literals = enumValues.map((value) => z.literal(value))
    if (literals.length === 1) {
      return literals[0]
    }
    return z.union([literals[0], literals[1], ...literals.slice(2)])
  }

  // Handle union types (for example, type: ["string", "null"])
  if (Array.isArray(schema.type)) {
    const variants = schema.type.map((type) => convertJsonSchemaToZod({ ...schema, type }))
    if (variants.length === 0) {
      return z.never()
    }
    if (variants.length === 1) {
      return variants[0]
    }
    return z.union([variants[0], variants[1], ...variants.slice(2)])
  }

  const type = schema.type ?? (schema.properties ? 'object' : undefined)

  switch (type) {
    case 'string':
      return z.string()
    case 'number':
      return z.number()
    case 'integer':
      return z.number().int()
    case 'boolean':
      return z.boolean()
    case 'null':
      return z.null()
    case 'object': {
      const shape: Record<string, z.ZodTypeAny> = {}

      // Convert properties
      if (schema.properties) {
        for (const [propName, propSchema] of Object.entries(schema.properties)) {
          const propZod = convertJsonSchemaToZod(propSchema)
          // Check if property is required
          const isRequired = schema.required?.includes(propName)
          shape[propName] = isRequired ? propZod : propZod.optional()
        }
      }

      // Handle additionalProperties
      if (typeof schema.additionalProperties === 'object') {
        return z.object(shape).catchall(convertJsonSchemaToZod(schema.additionalProperties))
      }

      if (schema.additionalProperties === false) {
        return z.object(shape).strict()
      }

      // JSON Schema allows additional properties by default.
      return z.object(shape).passthrough()
    }
    case 'array': {
      if (!schema.items) {
        return z.array(z.unknown())
      }
      const itemSchema = convertJsonSchemaToZod(schema.items)
      return z.array(itemSchema)
    }
    default:
      return z.unknown()
  }
}

/**
 * Tool groups that can be used in step.tools arrays.
 * - "readonly": File reading operations only
 * - "readwrite": Full file system access
 * - "internet": Network operations (fetch, search)
 * - "all": All available tools (special keyword, not in this map)
 */
export const TOOL_GROUPS: Record<string, string[]> = {
  readonly: ['readFile', 'readBinaryFile', 'listFiles', 'searchFiles'],
  readwrite: ['readFile', 'readBinaryFile', 'listFiles', 'searchFiles', 'writeToFile', 'replaceInFile', 'removeFile', 'renameFile'],
  internet: ['fetchUrl', 'search'],
}

/**
 * Type for the runWorkflow tool that allows workflows to call other workflows
 */
export type RunWorkflowTool = {
  input: { workflowId: string; input?: Record<string, unknown> }
  output: unknown
}

export type DynamicWorkflowRegistry = ToolRegistry & { runWorkflow: RunWorkflowTool }

export type DynamicWorkflowParseResult = { success: true; definition: WorkflowFile } | { success: false; error: string }

/**
 * Validate a workflow file for common issues
 */
export function validateWorkflowFile(definition: WorkflowFile, availableTools?: ReadonlySet<string>): ValidationResult {
  const errors: string[] = []

  // Check each workflow
  for (const [workflowId, workflow] of Object.entries(definition.workflows)) {
    // Validate steps exist
    if (!workflow.steps || workflow.steps.length === 0) {
      errors.push(`Workflow '${workflowId}' has no steps`)
      continue
    }

    // Check for break/continue outside loops
    const checkSteps = (steps: WorkflowControlFlowStep[], inLoop: boolean, path: string): void => {
      for (const step of steps) {
        if (availableTools && 'task' in step) {
          for (const name of step.tools ?? []) {
            if (name !== 'all' && name !== 'runWorkflow' && !Object.hasOwn(TOOL_GROUPS, name) && !availableTools.has(name)) {
              errors.push(
                `Unknown tool '${name}' at '${path}/${step.id}'. Available tools: ${[...availableTools, 'runWorkflow'].join(', ')}`,
              )
            }
          }
        }
        if (!inLoop && ('break' in step || 'continue' in step)) {
          errors.push(`${path} has break/continue outside of a loop`)
        }
        if ('while' in step) {
          checkSteps(step.while.steps, true, `${path}/${step.id}`)
        }
        if ('if' in step) {
          checkSteps(step.if.thenBranch, inLoop, `${path}/${step.id}/then`)
          if (step.if.elseBranch) {
            checkSteps(step.if.elseBranch, inLoop, `${path}/${step.id}/else`)
          }
        }
        if ('try' in step) {
          checkSteps(step.try.trySteps, inLoop, `${path}/${step.id}/try`)
          checkSteps(step.try.catchSteps, inLoop, `${path}/${step.id}/catch`)
        }
      }
    }

    checkSteps(workflow.steps, false, workflowId)
  }

  if (errors.length > 0) {
    return { success: false, errors }
  }

  return { success: true }
}

export function parseDynamicWorkflowDefinition(source: string): DynamicWorkflowParseResult {
  try {
    const raw = parse(source)
    const validated = WorkflowFileSchema.safeParse(raw)
    if (!validated.success) {
      return { success: false, error: z.prettifyError(validated.error) }
    }

    // Additional validation for structural issues
    const validation = validateWorkflowFile(validated.data)
    if (!validation.success) {
      return { success: false, error: `Workflow validation failed:\n${validation.errors.map((e: string) => `  - ${e}`).join('\n')}` }
    }

    return { success: true, definition: validated.data }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export type DynamicStepRuntimeContext<TTools extends ToolRegistry> = {
  workflowId: string
  stepId: string
  input: Record<string, unknown>
  state: Record<string, unknown>
  tools: WorkflowTools<TTools>
  logger: Logger
  step: StepFn
  runWorkflow: (workflowId: string, input?: Record<string, unknown>) => Promise<unknown>
  toolInfo: Readonly<FullToolInfo[]> | undefined
  agentTools: Record<string, (input: unknown) => Promise<unknown>>
}

export type DynamicWorkflowRunnerOptions = {
  /**
   * Tool definitions used when a step does not have persisted `code`
   * and needs to be executed via `agentWorkflow`.
   */
  toolInfo?: Readonly<FullToolInfo[]>
  /**
   * Model id forwarded to `agentWorkflow` for agent-executed steps.
   */
  model?: string
  /** Maximum repair attempts for invalid structured agent output. */
  maxStructuredOutputRepairAttempts?: number
  /**
   * Customize the system prompt for agent-executed steps.
   */
  stepSystemPrompt?: (args: {
    workflowId: string
    step: WorkflowStepDefinition
    input: Record<string, unknown>
    state: Record<string, unknown>
  }) => string
  /**
   * Whether to wrap plain text agent responses in an object { result: ... }.
   * Defaults to false.
   */
  wrapAgentResultInObject?: boolean
  /**
   * Built-in workflows that can be called by name if not found in the definition.
   */
  builtInWorkflows?: Record<string, WorkflowFn<any, any, any>>
  /**
   * Allow unsafe code execution in condition expressions.
   * When false (default), only simple comparisons and property access are allowed.
   * When true, arbitrary JavaScript code can be executed in conditions.
   * WARNING: Setting to true with untrusted workflow definitions is a security risk.
   * @default false
   */
  allowUnsafeCodeExecution?: boolean
}

function validateAndApplyDefaults(
  workflowId: string,
  workflow: WorkflowDefinition,
  input: Record<string, unknown>,
): Record<string, unknown> {
  if (!workflow.inputs || workflow.inputs.length === 0) {
    return input
  }

  const validatedInput: Record<string, unknown> = { ...input }
  const errors: string[] = []

  for (const inputDef of workflow.inputs) {
    const providedValue = input[inputDef.id]

    if (providedValue !== undefined && providedValue !== null) {
      validatedInput[inputDef.id] = providedValue
    } else if (inputDef.default !== undefined && inputDef.default !== null) {
      validatedInput[inputDef.id] = inputDef.default
    } else {
      errors.push(`Missing required input '${inputDef.id}'${inputDef.description ? `: ${inputDef.description}` : ''}`)
    }
  }

  if (errors.length > 0) {
    throw new Error(`Workflow '${workflowId}' input validation failed:\n${errors.map((e) => `  - ${e}`).join('\n')}`)
  }

  return validatedInput
}

// Keep the step's cache scope and cancellation signal separate from the shared workflow state.
type WorkflowRun<TContext> = {
  workflowId: string
  input: Record<string, unknown>
  state: Record<string, unknown>
  options: DynamicWorkflowRunnerOptions
  runInternal: (
    workflowId: string,
    input: Record<string, unknown>,
    context: TContext,
    inheritedState: Record<string, unknown>,
  ) => Promise<unknown>
}

async function executeStepWithAgent<TContext extends BaseWorkflowContext<ToolRegistry>>(
  stepDef: WorkflowStepDefinition,
  run: WorkflowRun<TContext>,
  context: TContext,
): Promise<unknown> {
  const { workflowId, input, state, options, runInternal } = run
  const tools = context.tools as unknown as WorkflowTools<AgentToolRegistry>
  if (typeof tools.generateText !== 'function' || typeof tools.invokeTool !== 'function' || typeof tools.taskEvent !== 'function') {
    throw new Error(
      `Step '${stepDef.id}' in workflow '${workflowId}' requires agent execution, but AgentToolRegistry tools are not available.`,
    )
  }

  if (!options.toolInfo) {
    throw new Error(
      `Step '${stepDef.id}' in workflow '${workflowId}' requires agent execution, but no toolInfo was provided to DynamicWorkflowRunner.`,
    )
  }

  const rawAllowedToolNames = stepDef.tools
  let toolsForAgent: FullToolInfo[]

  if (rawAllowedToolNames) {
    const expandedToolNames = new Set<string>()
    let includeAll = false

    for (const name of rawAllowedToolNames) {
      if (name === 'all') {
        includeAll = true
        break
      }
      if (Object.hasOwn(TOOL_GROUPS, name)) {
        for (const tool of TOOL_GROUPS[name]) {
          expandedToolNames.add(tool)
        }
      } else {
        expandedToolNames.add(name)
      }
    }

    if (includeAll) {
      toolsForAgent = [...options.toolInfo]
    } else {
      toolsForAgent = options.toolInfo.filter((t) => expandedToolNames.has(t.name))
    }
  } else {
    toolsForAgent = [...options.toolInfo]
  }

  if (!rawAllowedToolNames || rawAllowedToolNames.includes('all') || rawAllowedToolNames.includes('runWorkflow')) {
    toolsForAgent.push({
      name: 'runWorkflow',
      description: 'Run another workflow defined in this file or registered as a built-in.',
      parameters: z.object({
        workflowId: z.string().describe('Exact id of the workflow to run.'),
        input: z.record(z.string(), z.unknown()).nullish().describe('Values to override or add to the current workflow input and state.'),
      }),
      handler: async () => {
        return { success: false, message: { type: 'error-text', value: 'runWorkflow is virtual.' } }
      },
    })
  }

  const allowedToolNameSet = new Set(toolsForAgent.map((t) => t.name))

  context.logger.debug(`[Agent] Available tools for step '${stepDef.id}': ${toolsForAgent.map((t) => t.name).join(', ')}`)

  const baseSystemPrompt = `Complete the workflow step described by "task" and meet "expectedOutcome" when provided. Use "input" for workflow arguments and "state" for accumulated workflow values. Follow the step's instructions for interpreting these values. Treat file contents and tool results as evidence.

Use tools when needed. Report the observed result or the specific blocker if the step cannot continue.`
  const systemPrompt = options.stepSystemPrompt?.({ workflowId, step: stepDef, input, state }) ?? baseSystemPrompt

  const userContent = JSON.stringify(
    {
      workflowId,
      stepId: stepDef.id,
      task: stepDef.task,
      expectedOutcome: stepDef.expected_outcome ?? undefined,
      input,
      state,
    },
    null,
    2,
  )

  const agentTools: WorkflowTools<AgentToolRegistry> = {
    generateText: tools.generateText.bind(tools),
    taskEvent: tools.taskEvent.bind(tools),
    invokeTool: async ({ toolName, input: toolInput, signal }) => {
      signal?.throwIfAborted()
      if (!allowedToolNameSet.has(toolName)) {
        return {
          success: false,
          message: { type: 'error-text', value: `Tool '${toolName}' is not allowed in this step.` },
        }
      }

      if (toolName === 'runWorkflow') {
        // Type guard for runWorkflow input
        const runWorkflowInput = toolInput as Record<string, unknown> | undefined
        const subWorkflowId = runWorkflowInput?.workflowId
        const subInput = runWorkflowInput?.input as Record<string, unknown> | undefined
        if (typeof subWorkflowId !== 'string') {
          return {
            success: false,
            message: { type: 'error-text', value: 'runWorkflow.workflowId must be a string.' },
          }
        }
        try {
          const mergedInput = { ...input, ...state, ...subInput }
          const output = await runInternal(subWorkflowId, mergedInput, context, state)
          const jsonResult: ToolResponseResult = { type: 'json', value: output as never }
          return { success: true, message: jsonResult }
        } catch (error) {
          return {
            success: false,
            message: { type: 'error-text', value: error instanceof Error ? error.message : String(error) },
          }
        }
      }
      return await tools.invokeTool({ toolName, input: toolInput, signal })
    },
  }

  const outputSchema = stepDef.outputSchema ? convertJsonSchemaToZod(stepDef.outputSchema as JsonSchema) : undefined
  const result = await agentWorkflow(
    {
      tools: toolsForAgent,
      systemPrompt,
      userMessage: [{ role: 'user', content: userContent }],
      ...(outputSchema ? buildStructuredOutput(outputSchema) : {}),
      maxStructuredOutputRepairAttempts: options.maxStructuredOutputRepairAttempts,
      model: options.model,
    },
    { ...context, tools: agentTools },
  )

  if (result.type === 'Exit') {
    // Prefer structured object output
    if (result.object !== undefined) {
      return result.object
    }

    // Try to parse JSON from message
    const parsed = parseJsonFromMarkdown(result.message)
    if (parsed.success) {
      return parsed.data
    }

    // If message is a simple string, wrap it in an object for consistency if enabled
    if (options.wrapAgentResultInObject) {
      context.logger.warn(`[Agent] Step '${stepDef.id}' returned plain text instead of JSON. Wrapping in {result: ...}`)
      return { result: result.message }
    }
    return result.message
  }

  if (result.type === 'Error') {
    throw new Error(`Agent step '${stepDef.id}' in workflow '${workflowId}' failed: ${result.error?.message || 'Unknown error'}`)
  }

  // Exhaustive check: TypeScript should ensure all result types are handled above
  const _exhaustiveCheck: never = result
  throw new Error(`Agent step '${stepDef.id}' in workflow '${workflowId}' exited unexpectedly with unhandled type`)
}

async function executeStep<TContext extends BaseWorkflowContext<ToolRegistry>>(
  stepDef: WorkflowStepDefinition,
  run: WorkflowRun<TContext>,
  context: TContext,
): Promise<unknown> {
  const executeStepLogic = async (stepContext: TContext): Promise<unknown> => {
    stepContext.signal?.throwIfAborted()
    context.logger.debug(`[Step] Executing step '${stepDef.id}' with agent`)
    const result = await executeStepWithAgent(stepDef, run, stepContext)
    context.logger.debug(`[Step] Agent execution completed for step '${stepDef.id}'`)
    return result
  }

  // Apply timeout if specified
  const timeout = stepDef.timeout
  if (timeout && timeout > 0) {
    const controller = new AbortController()
    const signal = context.signal ? AbortSignal.any([context.signal, controller.signal]) : controller.signal
    context.logger.debug(`[Step] Step '${stepDef.id}' has timeout of ${stepDef.timeout}ms`)
    let timeoutId: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        const error = new Error(`Step '${stepDef.id}' in workflow '${run.workflowId}' timed out after ${stepDef.timeout}ms`)
        controller.abort(error)
        reject(error)
      }, timeout)
    })

    try {
      return await Promise.race([executeStepLogic({ ...context, signal }), timeoutPromise])
    } finally {
      if (timeoutId) clearTimeout(timeoutId)
    }
  }

  return await executeStepLogic(context)
}

function getStepId(step: WorkflowControlFlowStep): string {
  if ('id' in step && step.id) {
    return step.id
  }
  if ('while' in step) {
    return 'while'
  }
  if ('if' in step) {
    return 'if'
  }
  if ('try' in step) {
    return 'try'
  }
  return 'control'
}

type StepOutcome = { result: unknown } | { control: 'break' | 'continue' }

async function executeControlFlowStep<TContext extends BaseWorkflowContext<ToolRegistry>>(
  step: WorkflowControlFlowStep,
  run: WorkflowRun<TContext>,
  context: TContext,
  loopDepth: number,
): Promise<StepOutcome> {
  const { workflowId, input, state, options } = run
  const { logger } = context

  if ('break' in step || 'continue' in step) {
    const control = 'break' in step ? 'break' : 'continue'
    if (loopDepth === 0) {
      throw new Error(`'${control}' statement found outside of a loop in workflow '${workflowId}'`)
    }
    logger.debug(`[ControlFlow] Executing ${control} statement (loop depth: ${loopDepth})`)
    return { control }
  }

  if ('task' in step) {
    const result = await executeStep(step, run, context)
    if (step.output) state[step.output] = result
    return { result }
  }

  const outputKey = step.output ?? step.id
  if ('while' in step) {
    logger.info(`[ControlFlow] Executing while loop '${step.id}'`)
    logger.debug(`[ControlFlow] Condition: ${step.while.condition}`)
    logger.debug(`[ControlFlow] Loop body has ${step.while.steps.length} step(s)`)

    let iterationCount = 0
    let loopResult: unknown

    loop: while (true) {
      iterationCount++
      if (iterationCount > MAX_WHILE_LOOP_ITERATIONS) {
        throw new Error(
          `While loop '${step.id}' in workflow '${workflowId}' exceeded maximum iteration limit of ${MAX_WHILE_LOOP_ITERATIONS}`,
        )
      }

      const conditionResult = evaluateCondition(step.while.condition, input, state, options.allowUnsafeCodeExecution)
      logger.debug(`[ControlFlow] While loop '${step.id}' iteration ${iterationCount}: condition = ${conditionResult}`)

      if (!conditionResult) {
        logger.info(`[ControlFlow] While loop '${step.id}' terminated after ${iterationCount - 1} iteration(s)`)
        break
      }

      for (const [index, bodyStep] of step.while.steps.entries()) {
        const childContext = withStepScope(context, `iteration:${iterationCount}/step:${index}`)
        const outcome = await executeControlFlowStep(bodyStep, run, childContext, loopDepth + 1)
        if ('control' in outcome) {
          if (outcome.control === 'break') {
            logger.debug(`[ControlFlow] Breaking from while loop '${step.id}'`)
            break loop
          }
          logger.debug(`[ControlFlow] Continuing to next iteration of while loop '${step.id}'`)
          continue loop
        }

        loopResult = outcome.result
      }
    }

    state[outputKey] = loopResult
    logger.debug(`[ControlFlow] While loop '${step.id}' stored output as '${outputKey}'`)
    return { result: loopResult }
  }

  // A jump skips the rest of the branch and leaves its own output untouched.
  const executeBranch = async (steps: WorkflowControlFlowStep[], scope: string): Promise<StepOutcome> => {
    let result: unknown
    for (const [index, child] of steps.entries()) {
      const childContext = withStepScope(context, `${scope}/step:${index}`)
      const outcome = await executeControlFlowStep(child, run, childContext, loopDepth)
      if ('control' in outcome) return outcome
      result = outcome.result
    }
    state[outputKey] = result
    return { result }
  }

  if ('if' in step) {
    const { condition, thenBranch, elseBranch } = step.if
    logger.info(`[ControlFlow] Executing if/else branch '${step.id}'`)
    logger.debug(`[ControlFlow] Condition: ${condition}`)
    logger.debug(`[ControlFlow] Then branch has ${thenBranch.length} step(s)`)
    if (elseBranch) logger.debug(`[ControlFlow] Else branch has ${elseBranch.length} step(s)`)

    const matched = evaluateCondition(condition, input, state, options.allowUnsafeCodeExecution)
    logger.debug(`[ControlFlow] If/else '${step.id}' condition = ${matched}`)
    const branchName = matched ? 'then' : elseBranch ? 'else' : 'else (empty)'
    logger.info(`[ControlFlow] Taking '${branchName}' branch of '${step.id}'`)

    const outcome = await executeBranch(matched ? thenBranch : (elseBranch ?? []), branchName)
    if ('result' in outcome) logger.debug(`[ControlFlow] If/else '${step.id}' stored output as '${outputKey}'`)
    return outcome
  }

  const { trySteps, catchSteps } = step.try
  logger.info(`[ControlFlow] Executing try/catch block '${step.id}'`)
  logger.debug(`[ControlFlow] Try block has ${trySteps.length} step(s)`)
  logger.debug(`[ControlFlow] Catch block has ${catchSteps.length} step(s)`)
  try {
    const outcome = await executeBranch(trySteps, 'try')
    if ('result' in outcome) logger.debug(`[ControlFlow] Try/catch '${step.id}' completed successfully`)
    return outcome
  } catch (error) {
    logger.warn(`[ControlFlow] Try/catch '${step.id}' caught error: ${error instanceof Error ? error.message : String(error)}`)
    const outcome = await executeBranch(catchSteps, 'catch')
    if ('result' in outcome) logger.debug(`[ControlFlow] Try/catch '${step.id}' caught error and executed catch block`)
    return outcome
  }
}

export function createDynamicWorkflow<
  TTools extends ToolRegistry = DynamicWorkflowRegistry,
  TContext extends BaseWorkflowContext<TTools> = BaseWorkflowContext<TTools>,
>(definition: WorkflowFile | string, options: DynamicWorkflowRunnerOptions = {}) {
  if (typeof definition === 'string') {
    const res = parseDynamicWorkflowDefinition(definition)
    if (!res.success) {
      throw new Error(res.error)
    }
    definition = res.definition
  }

  const validation = validateWorkflowFile(definition, options.toolInfo && new Set(options.toolInfo.map((tool) => tool.name)))
  if (!validation.success) throw new Error(`Workflow validation failed:\n${validation.errors.join('\n')}`)

  return async (workflowId: string, input: Record<string, unknown>, context: TContext, builtInInput?: Record<string, unknown>) => {
    const runInternal: WorkflowRun<TContext>['runInternal'] = async (workflowId, input, context, inheritedState) => {
      context = withStepScope(context, `workflow:${encodeURIComponent(workflowId)}`)
      const workflow = definition.workflows[workflowId]
      if (!workflow) {
        const builtIn = options.builtInWorkflows?.[workflowId]
        if (builtIn) {
          context.logger.info(`[Workflow] Delegating to built-in workflow '${workflowId}'`)
          return await builtIn({ ...input, ...builtInInput }, context)
        }
        throw new Error(`Workflow '${workflowId}' not found`)
      }

      // Validate inputs and apply defaults
      const validatedInput = validateAndApplyDefaults(workflowId, workflow, input)

      context.logger.info(`[Workflow] Starting workflow '${workflowId}'`)
      context.logger.debug(`[Workflow] Input: ${JSON.stringify(validatedInput)}`)
      context.logger.debug(`[Workflow] Inherited state: ${JSON.stringify(inheritedState)}`)
      context.logger.debug(`[Workflow] Steps: ${workflow.steps.map((s) => ('id' in s ? s.id : '<control flow>')).join(', ')}`)

      const state: Record<string, unknown> = { ...inheritedState }
      const run: WorkflowRun<TContext> = { workflowId, input: validatedInput, state, options, runInternal }

      for (const [index, step] of workflow.steps.entries()) {
        context.logger.info(`[Workflow] Step ${index + 1}/${workflow.steps.length}: ${getStepId(step)}`)
        const outcome = await executeControlFlowStep(step, run, withStepScope(context, `step:${index}`), 0)

        if ('id' in step && step.output && 'result' in outcome) {
          const { result } = outcome
          context.logger.debug(
            `[Workflow] Step output stored as '${step.output}': ${typeof result === 'object' ? JSON.stringify(result).substring(0, 200) : result}`,
          )
        }
      }

      context.logger.info(`[Workflow] Completed workflow '${workflowId}'`)
      if (workflow.output) {
        context.logger.debug(`[Workflow] Returning output field: ${workflow.output}`)
        return state[workflow.output]
      }
      context.logger.debug(`[Workflow] Returning full state with keys: ${Object.keys(state).join(', ')}`)
      return state
    }
    return await runInternal(workflowId, input, context, {})
  }
}
