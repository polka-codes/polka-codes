import { expect, test } from 'bun:test'
import { resolveAgentConfig } from './config'

test('presets extend or replace the default discovery strategies', () => {
  const defaults = resolveAgentConfig({}).discovery.enabledStrategies
  expect(defaults).toEqual(['build-errors', 'failing-tests', 'type-errors', 'lint-issues'])
  for (const preset of ['conservative', 'balanced']) {
    expect(resolveAgentConfig({ preset }).discovery.enabledStrategies).toEqual(defaults)
  }
  expect(resolveAgentConfig({ preset: 'continuous-improvement' }).discovery.enabledStrategies).toEqual([...defaults, 'test-coverage'])
  expect(resolveAgentConfig({ preset: 'aggressive' }).discovery.enabledStrategies).toEqual([
    ...defaults,
    'test-coverage',
    'code-quality',
    'refactoring',
    'documentation',
    'security',
    'working-dir',
  ])
  expect(resolveAgentConfig({ preset: 'working-dir' })).toMatchObject({
    workingDir: './plans',
    discovery: { enabledStrategies: ['working-dir'], checkChanges: false },
  })
})
