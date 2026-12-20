import { describe, expect, it } from 'bun:test'
import { DEFAULT_AGENT_CONFIG, resolveAgentConfig } from './config'

describe('agent configuration', () => {
  it('uses the default configuration without overrides', () => {
    expect(resolveAgentConfig({})).toEqual(DEFAULT_AGENT_CONFIG)
  })

  it('merges partial settings from the config file and CLI', () => {
    const config = resolveAgentConfig(
      { strategy: 'continuous-improvement', continuousImprovement: { maxCycles: 2 } },
      {
        maxIterations: 10,
        continuousImprovement: { sleepTimeOnNoTasks: 120_000 },
        discovery: { enabledStrategies: ['test-coverage'] },
        safety: { enabledChecks: ['security-scan'] },
      },
    )
    expect(config.strategy).toBe('continuous-improvement')
    expect(config.maxIterations).toBe(10)
    expect(config.continuousImprovement).toEqual({
      ...DEFAULT_AGENT_CONFIG.continuousImprovement,
      sleepTimeOnNoTasks: 120_000,
      maxCycles: 2,
    })
    expect(config.discovery).toEqual({ ...DEFAULT_AGENT_CONFIG.discovery, enabledStrategies: ['test-coverage'] })
    expect(config.safety).toEqual({ ...DEFAULT_AGENT_CONFIG.safety, enabledChecks: ['security-scan'] })
  })

  it.each([
    { strategy: 'invalid' },
    { destructiveOperations: ['toString'] },
    { requireApprovalFor: 'invalid' },
    { approval: { maxAutoApprovalCost: -1 } },
    { continuousImprovement: { maxCycles: -1 } },
  ])('reports invalid config values through the same boundary: %j', (override) => {
    expect(() => resolveAgentConfig({}, override)).toThrow('Configuration validation failed')
  })
})

describe('approval configuration precedence', () => {
  it('uses the effective approval settings from each preset', () => {
    expect(resolveAgentConfig({ preset: 'conservative' }).approval).toEqual({
      level: 'all',
      autoApproveSafeTasks: false,
      maxAutoApprovalCost: 0,
    })
    expect(resolveAgentConfig({ preset: 'aggressive' }).approval).toEqual({
      level: 'none',
      autoApproveSafeTasks: true,
      maxAutoApprovalCost: 30,
    })
    expect(() => resolveAgentConfig({ preset: 'unknown' })).toThrow('Unknown agent preset')
  })

  it('preserves file settings until explicitly overridden and normalizes legacy fields', () => {
    const file = { preset: 'aggressive', requireApprovalFor: 'commits', autoApproveSafeTasks: false, maxAutoApprovalCost: 2 }
    const fromFile = resolveAgentConfig({}, file)
    expect(fromFile.approval).toEqual({ level: 'commits', autoApproveSafeTasks: false, maxAutoApprovalCost: 2 })
    expect(fromFile).not.toHaveProperty('requireApprovalFor')
    expect(fromFile).not.toHaveProperty('autoApproveSafeTasks')
    expect(fromFile).not.toHaveProperty('maxAutoApprovalCost')
    expect(resolveAgentConfig({ approval: { level: 'all' } }, file).approval).toEqual({
      level: 'all',
      autoApproveSafeTasks: false,
      maxAutoApprovalCost: 2,
    })
    expect(resolveAgentConfig({ requireApprovalFor: 'none' }, file).approval.level).toBe('none')
    expect(resolveAgentConfig({}, { preset: 'conservative' }).approval.level).toBe('all')
    expect(resolveAgentConfig({ preset: 'aggressive' }, { preset: 'conservative' }).approval.level).toBe('none')
    expect(resolveAgentConfig({ requireApprovalFor: 'none', approval: { level: 'all' } }).approval.level).toBe('all')
  })
})
