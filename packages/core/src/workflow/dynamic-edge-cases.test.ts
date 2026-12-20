import { describe, expect, it } from 'bun:test'
import type { FullToolInfo } from '../tool'
import type { AgentModelRound, AgentToolRegistry } from './agent.workflow'
import type { DynamicWorkflowParseResult } from './dynamic'
import { createDynamicWorkflow, parseDynamicWorkflowDefinition, validateWorkflowFile } from './dynamic'
import type { ValidationResult, WorkflowFile } from './dynamic-types'
import type { JsonResponseMessage } from './json-ai-types'
import { createContext, type StepFn, type WorkflowTools } from './workflow'

// Type guards for ValidationResult
type ValidationFailure = Extract<ValidationResult, { success: false }>

function asValidationFailure(result: ValidationResult): ValidationFailure {
  if (result.success) {
    throw new Error('Expected validation failure but got success')
  }
  return result
}

// Type guards for DynamicWorkflowParseResult
type ParseFailure = Extract<DynamicWorkflowParseResult, { success: false }>

function asParseFailure(result: DynamicWorkflowParseResult): ParseFailure {
  if (result.success) {
    throw new Error('Expected parse failure but got success')
  }
  return result
}

function createAgentTestContext(responses: JsonResponseMessage[][]) {
  const requests: Array<Pick<AgentToolRegistry['generateText']['input'], 'messages' | 'systemPrompt'>> = []
  const tools: WorkflowTools<AgentToolRegistry> = {
    generateText: async (input) => {
      requests.push({ messages: [...input.messages], systemPrompt: input.systemPrompt })
      const response = responses.shift()
      if (!response) {
        throw new Error('No mock model response available')
      }
      return {
        requestMessages: input.systemPrompt ? [{ role: 'system', content: input.systemPrompt }, ...input.messages] : [...input.messages],
        responseMessages: response,
      } satisfies AgentModelRound
    },
    invokeTool: async () => {
      throw new Error('No tools should be invoked')
    },
    taskEvent: async () => {},
  }

  return { context: createContext(tools), requests }
}

describe('Dynamic Workflow Edge Cases', () => {
  const mockToolInfo: FullToolInfo[] = [
    {
      name: 'testTool',
      description: 'A test tool',
      parameters: { type: 'object' } as any,
      handler: async () => ({ success: true, message: { type: 'text', value: 'Test result' } }),
    },
  ]

  describe('validation edge cases', () => {
    it('should reject workflow with no steps', () => {
      const workflowDef: WorkflowFile = {
        workflows: {
          empty: {
            task: 'Empty workflow',
            steps: [],
          },
        },
      }

      const result = validateWorkflowFile(workflowDef)
      const failure = asValidationFailure(result)
      expect(failure.errors).toContain("Workflow 'empty' has no steps")
    })

    it('should reject break statement outside loop', () => {
      const workflowDef: WorkflowFile = {
        workflows: {
          invalidBreak: {
            task: 'Invalid break',
            steps: [
              {
                id: 'invalidStep',
                break: true,
              },
            ],
          },
        },
      }

      const result = validateWorkflowFile(workflowDef)
      const failure = asValidationFailure(result)
      expect(failure.errors[0]).toContain('break/continue outside of a loop')
    })

    it('should reject continue statement outside loop', () => {
      const workflowDef: WorkflowFile = {
        workflows: {
          invalidContinue: {
            task: 'Invalid continue',
            steps: [
              {
                id: 'invalidStep',
                continue: true,
              },
            ],
          },
        },
      }

      const result = validateWorkflowFile(workflowDef)
      const failure = asValidationFailure(result)
      expect(failure.errors[0]).toContain('break/continue outside of a loop')
    })

    it('should accept break inside while loop', () => {
      const workflowDef: WorkflowFile = {
        workflows: {
          validBreak: {
            task: 'Valid break',
            steps: [
              {
                id: 'loopWithBreak',
                while: {
                  condition: 'true',
                  steps: [{ break: true }],
                },
              },
            ],
          },
        },
      }

      const result = validateWorkflowFile(workflowDef)
      expect(result.success).toBe(true)
    })

    it('should accept continue inside while loop', () => {
      const workflowDef: WorkflowFile = {
        workflows: {
          validContinue: {
            task: 'Valid continue',
            steps: [
              {
                id: 'loopWithContinue',
                while: {
                  condition: 'true',
                  steps: [{ continue: true }],
                },
              },
            ],
          },
        },
      }

      const result = validateWorkflowFile(workflowDef)
      expect(result.success).toBe(true)
    })

    it('should reject break inside if/else branch (not in loop)', () => {
      const workflowDef: WorkflowFile = {
        workflows: {
          breakInIf: {
            task: 'Break in if',
            steps: [
              {
                id: 'check',
                if: {
                  condition: 'true',
                  thenBranch: [{ break: true }],
                },
              },
            ],
          },
        },
      }

      const result = validateWorkflowFile(workflowDef)
      const failure = asValidationFailure(result)
      expect(failure.errors[0]).toContain('break/continue outside of a loop')
    })

    it('should accept break inside if/else inside while loop', () => {
      const workflowDef: WorkflowFile = {
        workflows: {
          breakInIfInLoop: {
            task: 'Valid break in if in loop',
            steps: [
              {
                id: 'loop',
                while: {
                  condition: 'true',
                  steps: [
                    {
                      id: 'check',
                      if: {
                        condition: 'true',
                        thenBranch: [{ break: true }],
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      }

      const result = validateWorkflowFile(workflowDef)
      expect(result.success).toBe(true)
    })
  })

  describe('parse errors', () => {
    it('should reject invalid YAML syntax', () => {
      const invalidYaml = `
workflows:
  test:
    task: Test
    steps: [
      id: step1
      invalid yaml here
`

      const result = parseDynamicWorkflowDefinition(invalidYaml)
      const failure = asParseFailure(result)
      expect(failure.error).toBeDefined()
    })

    it('should reject workflow with missing required fields', () => {
      const invalidWorkflow = `
workflows:
  test:
    steps: []
`

      const result = parseDynamicWorkflowDefinition(invalidWorkflow)
      const failure = asParseFailure(result)
      expect(failure.error).toContain('task')
    })
  })

  describe('input validation edge cases', () => {
    it('should validate that required inputs without defaults are checked', () => {
      const workflowDef: WorkflowFile = {
        workflows: {
          test: {
            task: 'Test required input',
            inputs: [
              {
                id: 'required',
                description: 'Required input',
              },
            ],
            steps: [
              {
                id: 'step1',
                task: 'Step 1',
              },
            ],
          },
        },
      }

      // Workflow creation should succeed
      const workflow = createDynamicWorkflow(workflowDef, {
        toolInfo: mockToolInfo,
      })

      expect(workflow).toBeDefined()
    })

    it('should handle inputs with defaults', () => {
      const workflowDef: WorkflowFile = {
        workflows: {
          test: {
            task: 'Test default input',
            inputs: [
              {
                id: 'value',
                description: 'Value with default',
                default: 42,
              },
            ],
            steps: [
              {
                id: 'step1',
                task: 'Step 1',
              },
            ],
            output: 'value',
          },
        },
      }

      const workflow = createDynamicWorkflow(workflowDef, {
        toolInfo: mockToolInfo,
      })

      expect(workflow).toBeDefined()
    })

    it('should handle multiple inputs with mixed defaults', () => {
      const workflowDef: WorkflowFile = {
        workflows: {
          test: {
            task: 'Test mixed inputs',
            inputs: [
              {
                id: 'required1',
                description: 'Required input 1',
              },
              {
                id: 'optional1',
                description: 'Optional input',
                default: 'default-value',
              },
              {
                id: 'required2',
                description: 'Required input 2',
              },
            ],
            steps: [
              {
                id: 'step1',
                task: 'Step 1',
              },
            ],
          },
        },
      }

      const workflow = createDynamicWorkflow(workflowDef, {
        toolInfo: mockToolInfo,
      })

      expect(workflow).toBeDefined()
    })
  })

  describe('nested control flow edge cases', () => {
    it('should handle deeply nested while loops', () => {
      const workflowDef: WorkflowFile = {
        workflows: {
          test: {
            task: 'Deeply nested loops',
            steps: [
              {
                id: 'outer',
                while: {
                  condition: 'state.i < 2',
                  steps: [
                    {
                      id: 'middle',
                      while: {
                        condition: 'state.j < 2',
                        steps: [
                          {
                            id: 'inner',
                            while: {
                              condition: 'state.k < 2',
                              steps: [{ id: 'work', task: 'Work' }],
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      }

      const result = validateWorkflowFile(workflowDef)
      expect(result.success).toBe(true)
    })

    it('should handle if/else with nested try/catch', () => {
      const workflowDef: WorkflowFile = {
        workflows: {
          test: {
            task: 'Nested try/catch in if',
            steps: [
              {
                id: 'check',
                if: {
                  condition: 'true',
                  thenBranch: [
                    {
                      id: 'tryBlock',
                      try: {
                        trySteps: [{ id: 'attempt', task: 'Try' }],
                        catchSteps: [{ id: 'recover', task: 'Catch' }],
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      }

      const result = validateWorkflowFile(workflowDef)
      expect(result.success).toBe(true)
    })
  })

  describe('workflow not found errors', () => {
    it('should throw error for non-existent workflow', async () => {
      const workflowDef: WorkflowFile = {
        workflows: {
          existing: {
            task: 'Existing workflow',
            steps: [{ id: 'step1', task: 'Step 1' }],
          },
        },
      }

      const workflow = createDynamicWorkflow(workflowDef, {
        toolInfo: mockToolInfo,
      })

      const mockStep: StepFn = async (_name, optionsOrFn, fn?) => {
        const actualFn = fn || optionsOrFn
        if (typeof actualFn === 'function') {
          return await actualFn()
        }
        throw new Error('Expected function')
      }

      const mockContext = {
        tools: {} as any,
        logger: {
          info: (_msg: string) => {},
          debug: (_msg: string) => {},
          warn: (_msg: string) => {},
          error: (_msg: string) => {},
        },
        step: mockStep,
      }

      await expect(workflow('nonexistent', {}, mockContext)).rejects.toThrow("Workflow 'nonexistent' not found")
    })
  })

  it('retains the last completed loop result when a branch breaks out of recovery', async () => {
    const run = createDynamicWorkflow<AgentToolRegistry>(
      {
        workflows: {
          main: {
            task: 'Stop after recording a failed attempt',
            steps: [
              {
                id: 'loop',
                while: {
                  condition: 'true',
                  steps: [
                    { id: 'start', task: 'Get attempt', output: 'attempt' },
                    {
                      id: 'guard',
                      try: {
                        trySteps: [{ id: 'fail', if: { condition: 'invalid', thenBranch: [] } }],
                        catchSteps: [
                          { id: 'record', task: 'Record error', output: 'error' },
                          { id: 'stop', if: { condition: 'state.error', thenBranch: [{ break: true }] } },
                        ],
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
      { toolInfo: [] },
    )
    const { context } = createAgentTestContext([[{ role: 'assistant', content: '1' }], [{ role: 'assistant', content: 'failed' }]])
    expect(await run('main', {}, context)).toStrictEqual({ attempt: 1, error: 'failed', loop: 1 })
  })

  it('stores the last branch result under the selected output or the control step id', async () => {
    const run = createDynamicWorkflow<AgentToolRegistry>(
      {
        workflows: {
          main: {
            task: 'Choose a result',
            steps: [
              {
                id: 'guard',
                try: {
                  trySteps: [
                    { id: 'first', task: 'Read the status', output: 'ready' },
                    {
                      id: 'choose',
                      output: 'selection',
                      if: {
                        condition: 'state.ready',
                        thenBranch: [],
                        elseBranch: [{ id: 'no', task: 'Wait' }],
                      },
                    },
                  ],
                  catchSteps: [],
                },
              },
            ],
          },
        },
      },
      { toolInfo: [] },
    )
    const { context } = createAgentTestContext([[{ role: 'assistant', content: 'false' }], [{ role: 'assistant', content: 'wait' }]])
    expect(await run('main', {}, context)).toStrictEqual({ ready: false, selection: 'wait', guard: 'wait' })
  })

  describe('agent step output prompting', () => {
    it('sends structured context with a generated output contract', async () => {
      const workflowDef: WorkflowFile = {
        workflows: {
          main: {
            task: 'Prepare a structured summary',
            steps: [
              {
                id: 'seed',
                task: 'Create seed state',
                tools: [],
                output: 'seedResult',
              },
              {
                id: 'summarize',
                task: 'Summarize the payload',
                expected_outcome: 'A concise summary and item count',
                tools: [],
                output: 'result',
                outputSchema: {
                  type: 'object',
                  properties: {
                    summary: { type: 'string' },
                    count: { type: 'integer' },
                  },
                  required: ['summary', 'count'],
                  additionalProperties: false,
                },
              },
            ],
            output: 'result',
          },
        },
      }
      const workflow = createDynamicWorkflow<AgentToolRegistry>(workflowDef, { toolInfo: [] })
      const { context, requests } = createAgentTestContext([
        [{ role: 'assistant', content: JSON.stringify({ status: 'ready' }) }],
        [{ role: 'assistant', content: JSON.stringify({ summary: 'Two items', count: 2 }) }],
      ])
      const input = { payload: { title: 'Example', items: ['one', 'two'] } }

      const result = await workflow('main', input, context)

      expect(result).toEqual({ summary: 'Two items', count: 2 })
      expect(requests).toHaveLength(2)

      const targetRequest = requests[1]
      const userMessage = targetRequest.messages.find((message) => message.role === 'user')
      if (!userMessage || typeof userMessage.content !== 'string') {
        throw new Error('Expected a JSON user message')
      }
      expect(`${targetRequest.systemPrompt}\n\n${userMessage.content}`).toMatchSnapshot()
      expect(JSON.parse(userMessage.content)).toEqual({
        workflowId: 'main',
        stepId: 'summarize',
        task: 'Summarize the payload',
        expectedOutcome: 'A concise summary and item count',
        input,
        state: { seedResult: { status: 'ready' } },
      })

      expect(targetRequest.systemPrompt).toContain('<output_contract>')
      expect(targetRequest.systemPrompt).toContain('summary: string')
      expect(targetRequest.systemPrompt).toContain('count: number')
      expect(targetRequest.systemPrompt).not.toContain('JSON Schema')
    })

    it('preserves stepSystemPrompt as a full override', async () => {
      const workflowDef: WorkflowFile = {
        workflows: {
          main: {
            task: 'Run one step',
            steps: [{ id: 'custom', task: 'Return the result', tools: [], output: 'result' }],
            output: 'result',
          },
        },
      }
      const workflow = createDynamicWorkflow<AgentToolRegistry>(workflowDef, {
        toolInfo: [],
        stepSystemPrompt: () => 'Custom system prompt.',
      })
      const { context, requests } = createAgentTestContext([[{ role: 'assistant', content: 'done' }]])

      expect(await workflow('main', {}, context)).toBe('done')
      expect(requests[0].systemPrompt).toBe('Custom system prompt.')
    })

    it('reprompts when a step result violates its output schema', async () => {
      const workflowDef: WorkflowFile = {
        workflows: {
          main: {
            task: 'Return a structured summary',
            steps: [
              {
                id: 'summarize',
                task: 'Summarize the payload',
                tools: [],
                output: 'result',
                outputSchema: {
                  type: 'object',
                  properties: {
                    summary: { type: 'string' },
                    count: { type: 'integer' },
                  },
                  required: ['summary', 'count'],
                  additionalProperties: false,
                },
              },
            ],
            output: 'result',
          },
        },
      }
      const workflow = createDynamicWorkflow<AgentToolRegistry>(workflowDef, { toolInfo: [] })
      const { context, requests } = createAgentTestContext([
        [{ role: 'assistant', content: JSON.stringify({ summary: 'Wrong type', count: 'two' }) }],
        [{ role: 'assistant', content: JSON.stringify({ summary: 'Two items', count: 2 }) }],
      ])

      const result = await workflow('main', { payload: ['one', 'two'] }, context)

      expect(result).toEqual({ summary: 'Two items', count: 2 })
      expect(requests).toHaveLength(2)
      expect(requests[1].messages.at(-1)).toMatchObject({
        role: 'user',
        content: expect.stringContaining('JSON does not match the required schema:'),
      })
    })
  })
})
