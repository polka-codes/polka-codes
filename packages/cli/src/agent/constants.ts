import { z } from 'zod'
import type { AgentConfig, WorkflowName } from './types'
import { Priority } from './types'

// Re-export Priority for convenience
export { Priority }

/**
 * Mapping of task types to workflows
 */
export const WORKFLOW_MAPPING = {
  feature: 'code',
  bugfix: 'code',
  refactor: 'code',
  refactoring: 'code',
  test: 'code',
  testing: 'code',
  docs: 'code',
  documentation: 'code',
  review: 'review',
  commit: 'commit',
  analysis: 'plan',
  security: 'fix',
  optimization: 'code',
  other: 'plan',
  plan: 'plan',
  task: 'code',
  delete: 'code',
  'force-push': 'code',
  reset: 'code',
} satisfies Record<string, WorkflowName>

export const taskTypeSchema = z.custom<keyof typeof WORKFLOW_MAPPING>(
  (value) => typeof value === 'string' && Object.hasOwn(WORKFLOW_MAPPING, value),
)

/**
 * Default discovery strategies
 */
export const DEFAULT_DISCOVERY_STRATEGIES = ['build-errors', 'failing-tests', 'type-errors', 'lint-issues'] as const

const advancedStrategies = ['test-coverage', 'code-quality', 'refactoring', 'documentation', 'security', 'working-dir']

/**
 * Configuration presets
 */
export const CONFIG_PRESETS: Record<string, Partial<AgentConfig>> = {
  conservative: {
    approval: { level: 'all', autoApproveSafeTasks: false, maxAutoApprovalCost: 0 },
  },
  balanced: {
    approval: { level: 'destructive', autoApproveSafeTasks: true, maxAutoApprovalCost: 10 },
  },
  aggressive: {
    approval: { level: 'none', autoApproveSafeTasks: true, maxAutoApprovalCost: 30 },
    pauseOnError: false,
    maxConcurrency: 2,
    discovery: {
      enabledStrategies: [...DEFAULT_DISCOVERY_STRATEGIES, ...advancedStrategies],
      checkChanges: false,
    },
  },

  'continuous-improvement': {
    strategy: 'continuous-improvement',
    continueOnCompletion: true,
    approval: { level: 'commits', autoApproveSafeTasks: true, maxAutoApprovalCost: 15 },
    pauseOnError: false,
    maxConcurrency: 2,
    discovery: {
      enabledStrategies: [...DEFAULT_DISCOVERY_STRATEGIES, 'test-coverage'],
      checkChanges: true,
    },
  },

  'working-dir': {
    strategy: 'continuous-improvement',
    continueOnCompletion: true,
    approval: { level: 'commits', autoApproveSafeTasks: true, maxAutoApprovalCost: 30 },
    pauseOnError: false,
    workingDir: './plans', // Default working directory
    discovery: {
      enabledStrategies: ['working-dir'],
      checkChanges: false,
    },
  },
}
