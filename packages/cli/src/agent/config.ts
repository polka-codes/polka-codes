import { deepMerge } from '@polka-codes/core'
import { z } from 'zod'
import { ConfigurationError } from '../errors'
import { CONFIG_PRESETS, DEFAULT_AGENT_CONFIG, WORKFLOW_MAPPING } from './constants'
import type { AgentConfig, TaskType } from './types'

const ContinuousImprovementConfigSchema = z.object({
  sleepTimeOnNoTasks: z.number().int().positive().default(60000),
  sleepTimeBetweenTasks: z.number().int().nonnegative().default(5000),
  maxCycles: z.number().int().nonnegative().default(0),
})

const DiscoveryConfigSchema = z.object({
  enabledStrategies: z.array(z.string()).min(1),
  checkChanges: z.boolean().default(true),
})

const AgentConfigSchema = z.object({
  strategy: z.enum(['goal-directed', 'continuous-improvement']).default('goal-directed'),
  continueOnCompletion: z.boolean().default(false),
  maxIterations: z.number().int().nonnegative().default(0),
  timeout: z.number().int().nonnegative().default(0),
  pauseOnError: z.boolean().default(true),
  workingBranch: z.string().default('main'),
  maxConcurrency: z.number().int().min(1).default(1),
  autoSaveInterval: z.number().int().min(1000).default(30000),
  enableProgress: z.boolean().default(true),
  destructiveOperations: z
    .array(z.custom<TaskType>((value) => typeof value === 'string' && Object.hasOwn(WORKFLOW_MAPPING, value)))
    .default([]),
  workingDir: z.string().optional(),
  continuousImprovement: ContinuousImprovementConfigSchema.default(DEFAULT_AGENT_CONFIG.continuousImprovement),
  discovery: DiscoveryConfigSchema.default(DEFAULT_AGENT_CONFIG.discovery),
  preset: z.string().optional(),
  stateDir: z.string().optional(),
  approval: z.object({
    level: z.enum(['none', 'destructive', 'commits', 'all']).default('destructive'),
    autoApproveSafeTasks: z.boolean().default(true),
    maxAutoApprovalCost: z.number().int().nonnegative().default(5),
  }),
  safety: z.object({
    enabledChecks: z.array(z.string()).default([]),
    blockDestructive: z.boolean().default(true),
    maxFileSize: z.number().int().positive().default(10485760),
  }),
  healthCheck: z
    .object({
      enabled: z.boolean().default(false),
      interval: z.number().int().positive().default(60000),
    })
    .optional(),
})

function parseConfig<Schema extends z.ZodType>(schema: Schema, value: unknown): z.output<Schema> {
  const result = schema.safeParse(value)
  if (!result.success) {
    const errors = result.error.issues.map(({ path, message }) => (path.length ? `${path.join('.')}: ${message}` : message))
    throw new ConfigurationError(`Configuration validation failed:\n${errors.join('\n')}`)
  }
  return result.data
}

const approvalOverridesSchema = z.object({
  level: z.enum(['none', 'destructive', 'commits', 'all']).optional(),
  autoApproveSafeTasks: z.boolean().optional(),
  maxAutoApprovalCost: z.number().int().nonnegative().optional(),
})

function normalizeOverrides(input: unknown): Record<string, unknown> {
  const { requireApprovalFor, autoApproveSafeTasks, maxAutoApprovalCost, approval, ...config } = parseConfig(
    z.record(z.string(), z.unknown()),
    input,
  )
  const legacy = parseConfig(approvalOverridesSchema, {
    ...(requireApprovalFor !== undefined ? { level: requireApprovalFor } : {}),
    ...(autoApproveSafeTasks !== undefined ? { autoApproveSafeTasks } : {}),
    ...(maxAutoApprovalCost !== undefined ? { maxAutoApprovalCost } : {}),
  })
  if (approval !== undefined || Object.keys(legacy).length > 0) {
    config.approval = { ...legacy, ...(approval === undefined ? {} : parseConfig(approvalOverridesSchema, approval)) }
  }
  return config
}

export function resolveAgentConfig(cliOptions: unknown, fileConfig: unknown = {}): AgentConfig {
  const cli = normalizeOverrides(cliOptions)
  const file = normalizeOverrides(fileConfig)
  const presetName = parseConfig(z.string().optional(), cli.preset ?? file.preset)
  let config = DEFAULT_AGENT_CONFIG
  if (presetName) {
    if (!Object.hasOwn(CONFIG_PRESETS, presetName)) throw new ConfigurationError(`Unknown agent preset: ${presetName}`)
    config = mergeConfig(config, CONFIG_PRESETS[presetName])
  }
  return mergeConfig(mergeConfig(config, file), cli)
}

/** Objects merge only at the supported configuration sections; arrays replace. */
function mergeConfig(base: AgentConfig, override: Record<string, unknown>): AgentConfig {
  return parseConfig(
    AgentConfigSchema,
    deepMerge<Record<string, unknown>>({ ...base }, override, ['continuousImprovement', 'discovery', 'approval', 'safety', 'healthCheck']),
  )
}
