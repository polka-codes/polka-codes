import { describe, expect, it } from 'bun:test'
import { z } from 'zod'
import { compileWorkflow, linkWorkflows, loadWorkflows, workflowContract } from './index.js'

import { unwrap } from './unwrap.test.js'

const parse = (yaml: string) => unwrap(compileWorkflow(yaml))
describe('workflow admission', () => {
  it('requires an explicit allowance for unconditional loops and rejects oversized ones', () => {
    for (const step of ['while: true, do: [repo/task]', 'repeat: [repo/task], until: false']) {
      for (const suffix of ['', ', maxIterations: 101']) {
        expect(compileWorkflow(`name: test\nsteps: [{${step}${suffix}}]`)).toMatchObject({
          success: false,
          error: expect.stringContaining('maxIterations'),
        })
      }
      expect(compileWorkflow(`name: test\nsteps: [{${step}, maxIterations: 100}]`).success).toBe(true)
    }
  })

  it('keeps each branch linked to the source and resolves until against the current attempt', () => {
    const program = parse(`name: verify
steps:
  - repeat:
      - each: $input.items
        label: $item.path
        do:
          - repo/check: $item
      - prompt: Are all checks complete?
        id: verdict
    until: $verdict.done === true
  - tool: present
    input: { content: $ }
`)
    expect(program.steps.map((s) => [s.op, s.line])).toEqual([
      ['repeat', 3],
      ['each', 4],
      ['call', 7],
      ['next', 4],
      ['prompt', 8],
      ['next', 3],
      ['tool', 11],
    ])
    expect(program.steps[0]).toMatchObject({ end: 6 })
    expect(program.steps[1]).toMatchObject({ end: 4 })
    expect(program.bindings).toEqual({ '$verdict.done === true': ['$verdict'] })
  })

  it('rejects invalid bindings, ambiguous operations and unsupported modifiers before dispatch', () => {
    for (const step of [
      'system/plan: $missing',
      'plan: $input',
      'prompt: Test\n    tool: readFile',
      'tool: present\n    async: true',
      'tool: present\n    id: state',
      'tool: present\n    if: $input.enabled && $missing',
      'tool: present\n    if: $input.enabled &&',
      'tool: present\n    if: $$input.enabled',
      'tool: present\n    if: $state.missing > 0',
      "tool: present\n    if: $state['missing'] > 0",
      'each: items\n    do: [system/code]',
      'await: done',
      'set: { missing: 1 }',
      'each: $input\n    concurrency: 4\n    do: [system/code]',
      'tool: present\n    id: named\n  - system/code: $named\n    id: named',
      'repeat: [{prompt: Inspect, id: found}]\n    until: $found.done\n  - system/code: $found',
      'waitUntil: $.done\n    interval: 0s\n    do: [system/check]',
    ]) {
      const result = compileWorkflow(`name: main\nsteps:\n  - ${step}`)
      expect(result.success, step).toBe(false)
      if (!result.success) expect(result.error).toMatch(/Line \d+/)
    }
  })
  it('leaves prompts and command text literal, parses actual JS references and rejects duplicate YAML keys', () => {
    const program = parse(`name: example
steps:
  - prompt: $notAnId
  - command: echo "$HOME"
  - script: |
      // $comment
      return { $field: $input.rows.map($row => $row.$value), title: '$literal' }
`)
    expect(Object.values(program.bindings)).toEqual([['$input']])
    expect(compileWorkflow('name: test\nname: other\nprompt: x').success).toBe(false)
    expect(compileWorkflow('name: test\nstate: {count: $unknown.value}\nprompt: x').success).toBe(false)
    expect(parse('name: test\nstate: {count: $input.count + 1}\nprompt: x').bindings).toEqual({ '$input.count + 1': ['$input'] })
  })
  it('pins reachable calls under the source namespace and rejects recursive inherited hooks', () => {
    const root = parse(`name: main
steps: [repo/check]
hooks:
  pre-commit: [repo/check]
`)
    const defs = [
      { source: 'user', program: root },
      { source: 'repo', program: parse('name: check\nsteps: [{hook: pre-commit}]') },
    ] as const
    expect(linkWorkflows('user/main', defs)).toMatchObject({ success: false, error: expect.stringContaining('Recursive workflow') })
    expect(linkWorkflows('repo/check', defs)).toMatchObject({ success: true, data: { programs: { 'repo/check': defs[1].program } } })
    expect(linkWorkflows('user/main', [defs[0]])).toMatchObject({ success: false, error: expect.stringContaining('repo/check') })
    expect(linkWorkflows('repo/check', [...defs, defs[1]]).success).toBe(false)
    expect(linkWorkflows('repo/check', defs, {}, ['user/main', 'user/main'])).toMatchObject({
      success: false,
      error: expect.stringContaining('Duplicate'),
    })
  })
  it('loads global policies only at reachable hooks, checking their dependencies and preventing recursive dispatch', () => {
    const policies = ['user/checks']
    const checks = { source: 'user', program: parse('name: checks\nhooks: { review: [repo/verify], other: [repo/unknown] }') } as const
    const first = { source: 'repo', program: parse('name: main\nsteps: [repo/verify]') } as const
    const verify = { source: 'repo', program: parse('name: verify\nprompt: Review') } as const
    expect(unwrap(linkWorkflows('repo/main', [first, verify], {}, policies)).policies).toEqual([])
    const hook = { ...first, program: parse('name: main\nsteps: [{ hook: review }]') }
    const bundle = unwrap(linkWorkflows('repo/main', [hook, checks, verify], {}, policies))
    expect(bundle.policies).toEqual(policies)
    expect(Object.keys(bundle.programs)).toEqual(['repo/main', 'user/checks', 'repo/verify'])
    const recursive = { ...verify, program: parse('name: verify\nsteps: [{ hook: review }]') }
    expect(linkWorkflows('repo/main', [hook, checks, recursive], {}, policies)).toMatchObject({
      success: false,
      error: expect.stringContaining('Recursive workflow'),
    })
    expect(linkWorkflows('user/checks', [checks])).toMatchObject({ success: false, error: expect.stringContaining('cannot run') })
    expect(linkWorkflows('repo/main', [hook, verify], {}, ['repo/verify'])).toMatchObject({
      success: false,
      error: expect.stringContaining('hooks-only'),
    })
    for (const field of ['input: string', 'output: boolean', 'return: true']) {
      expect(compileWorkflow(`name: checks\n${field}\nhooks: { review: [repo/verify] }`).success).toBe(false)
    }
    expect(compileWorkflow('name: checks\nhooks: {}').success).toBe(false)
  })

  it('validates registered tool names independently of agent tools and rejects missing contracts', () => {
    const program = parse('name: main\ntools: [repo.read]\nsteps: [{tool: show}]')
    const catalog = { agentTools: new Set(['repo.read']), tools: new Set(['show']) }
    const definition = { source: 'task', program } as const
    expect(linkWorkflows('task/main', [definition], catalog).success).toBe(true)
    expect(linkWorkflows('task/main', [definition], { tools: catalog.tools }).success).toBe(false)
    expect(linkWorkflows('task/main', [definition], { agentTools: catalog.agentTools }).success).toBe(false)
    expect(linkWorkflows('task/main', [{ ...definition, program: { ...program, output: 'Missing' } }], catalog).success).toBe(false)
  })
  it('checks optional fields, alternatives, lists and host-defined contracts', () => {
    const schema = workflowContract(
      { report: 'Report', checks: [{ status: 'passed | failed', 'errors?': 'string[]' }] },
      new Map([['Report', z.literal('check.md')]]),
    )
    const valid = { report: 'check.md', checks: [{ status: 'passed' }, { status: 'failed', errors: ['timeout'] }] }
    expect(schema.parse(valid)).toEqual(valid)
    expect(schema.safeParse({ ...valid, report: 'other' }).success).toBe(false)
    expect(schema.safeParse({ ...valid, checks: [{ status: 'unknown' }] }).success).toBe(false)
  })
  it('links owner hooks for direct and agent operations and prevents tool expansion', () => {
    const catalog = {
      tools: new Set(['read', 'git.commit']),
      groups: new Map([['git', ['read', 'git.commit']]]),
      hooks: new Map([['git.commit', ['pre-commit']]]),
    }
    const check = { source: 'repo', program: parse('name: check\nprompt: Check') } as const
    for (const body of ['steps: [{tool: git.commit}]', 'tools: [git]\nsteps: [{prompt: Commit, tools: [git.commit]}]']) {
      const root = { source: 'user', program: parse(`name: main\n${body}\nhooks:\n  pre-commit: [repo/check]`) } as const
      expect(linkWorkflows('user/main', [root], catalog)).toMatchObject({ success: false, error: expect.stringContaining('repo/check') })
      expect(unwrap(linkWorkflows('user/main', [root, check], catalog)).programs['repo/check']).toEqual(check.program)
    }
    const elevated = parse('name: main\ntools: [read]\nsteps: [{prompt: Commit, tools: [git]}]')
    expect(linkWorkflows('user/main', [{ source: 'user', program: elevated }], catalog).success).toBe(false)
  })
  it('checks known child arguments and returns while deferring expressions to runtime', () => {
    const check = { source: 'repo', program: parse('name: check\ninput: {task: string, files: "string[]"}\nprompt: Check') } as const
    const link = (body: string) =>
      linkWorkflows('user/main', [{ source: 'user', program: parse(`name: main\nsteps:\n  - ${body}`) }, check])
    expect(link('repo/check').success).toBe(false)
    expect(link('repo/check: {task: 3, files: $input}').success).toBe(false)
    expect(link('repo/check: {task: $input, files: [a, $input.path]}').success).toBe(true)
    expect(link('repo/check: $input\noutput: number\nreturn: invalid')).toEqual({
      success: false,
      error: 'user/main: Invalid return value for workflow output contract',
    })
  })
})

it('links a typed child and validates only the skills selected for each prompt', () => {
  const main = parse(`name: main
input: { path: string }
skills: [review]
steps:
  - repo/check: { path: $input.path }
    id: result
  - prompt: Explain the failure
    if: $result.failed
    skills: [explain]
  - prompt: Summarize
    skills: []
`)
  const child = parse(`name: check
input: { path: Path }
output: { failed: boolean }
prompt: Check file`)
  const definitions = [
    { source: 'repo', program: main },
    { source: 'repo', program: child },
  ] as const
  const contracts = new Map([['Path', z.string().min(1)]])
  const catalog = { contracts, skills: new Set(['explain']) }
  expect(unwrap(linkWorkflows('repo/main', definitions, catalog)).programs).toEqual({ 'repo/main': main, 'repo/check': child })
  expect(linkWorkflows('repo/main', definitions, { contracts })).toEqual({
    success: false,
    error: 'repo/main: Line 7: Unknown skill explain',
  })
  expect(
    linkWorkflows('repo/main', definitions, { ...catalog, checkStep: (step) => (step.op === 'prompt' ? 'Prompts disabled' : undefined) }),
  ).toMatchObject({
    success: false,
    error: expect.stringContaining('repo/check: Line 4: Prompts disabled'),
  })
})

it('locates errors in YAML, definitions, references and linked calls', () => {
  expect(compileWorkflow('name: test\nsteps: [')).toMatchObject({ success: false, error: expect.stringContaining('line 2') })
  expect(compileWorkflow('name: test\nprompt: ok\nreturn: $missing')).toEqual({
    success: false,
    error: 'Line 3: Unknown reference $missing',
  })
  expect(compileWorkflow('name: test\nprompt: ok\nextra: true')).toMatchObject({ success: false, error: expect.stringContaining('Line 3') })
  const program = parse('name: main\nsteps:\n  - repo/missing')
  expect(linkWorkflows('repo/main', [{ source: 'repo', program }])).toEqual({
    success: false,
    error: 'repo/main: Line 3: Unknown workflow repo/missing',
  })
})

it('reports the failing caller during lazy loading and reuses a loaded child', async () => {
  const main = parse('name: main\nsteps: [repo/check, repo/check]')
  const child = parse('name: check\nsteps:\n  - prompt: Check\n    output: Report')
  const reads: string[] = []
  const load = async (name: string) => {
    reads.push(name)
    return { success: true, data: name === 'repo/main' ? main : child } as const
  }
  const bundle = unwrap(await loadWorkflows('repo/main', load, { contracts: new Map([['Report', z.string()]]) }))
  expect(reads).toEqual(['repo/main', 'repo/check'])
  expect(bundle.programs['repo/check']).toEqual(child)
  expect(await loadWorkflows('repo/main', load)).toEqual({
    success: false,
    error: 'repo/check: Line 3: Unknown workflow contract: Report',
  })
  expect(
    await loadWorkflows('repo/main', async (name) => (name === 'repo/main' ? load(name) : { success: false, error: 'Unavailable' })),
  ).toEqual({
    success: false,
    error: 'repo/main: Line 2: repo/check: Unavailable',
  })
})

it('checks escaped dollar literals against the value the host will receive', () => {
  const contracts = new Map([['Price', z.object({ labels: z.array(z.literal('$5')) })]])
  const child = parse('name: check\ninput: Price\nprompt: Check')
  const link = (label: string) => {
    const main = parse(`name: main\nsteps:\n  - repo/check: {labels: [${label}]}`)
    return linkWorkflows(
      'repo/main',
      [
        { source: 'repo', program: main },
        { source: 'repo', program: child },
      ],
      { contracts },
    )
  }
  expect(link('$$5').success).toBe(true)
  expect(link('$$10').success).toBe(false)
  expect(link('$input.label').success).toBe(true)
})

it('links only literal, supported model tiers and checks nested calls in their effective scope', () => {
  for (const source of [
    'models: default, limit: 1',
    'models: auto, limit: 1',
    'models: $input, limit: 1',
    'models: provider/model, limit: 2',
    'models: lite, limit: 1, extra: 1',
    'models: lite, limit: 0',
    'models: lite',
  ]) {
    const result = compileWorkflow(`name: main\nsteps:\n  - each: { ${source} }\n    do: [repo/child]`)
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('Line 3:') })
  }
  const definitions = [
    `name: main
model: standard
steps:
  - tool: write
  - repo/child
  - each: { models: advanced, limit: 3 }
    do:
      - repo/child
      - each: [x]
        do:
          - each: { models: lite, limit: 1 }
            do: [system/review]
      - system/review
  - prompt: Summarize`,
    // The child uses the same tier both times, but only the bound visit passes it on.
    'name: child\nmodel: advanced\nsteps: [repo/leaf]',
    'name: leaf\nmodel: lite\nprompt: Inspect',
  ].map((source) => ({ source: 'repo' as const, program: parse(source) }))
  const tools = new Set(['write'])
  expect(linkWorkflows('repo/main', definitions, { tools })).toMatchObject({ success: false, error: expect.stringContaining('advanced') })
  const models: (string | undefined)[] = []
  unwrap(
    linkWorkflows('repo/main', definitions, {
      tools,
      native: new Map([['system/review', null]]),
      modelTiers: new Set(['advanced', 'lite']),
      checkModel: ({ model }) => {
        models.push(model)
        return undefined
      },
    }),
  )
  expect(models).toEqual(['lite', 'advanced', 'lite', 'advanced', 'standard'])
})
