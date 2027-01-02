import type { Value } from '../program.js'
import { err, type Result } from '../result.js'
import { activeCheckpoints, type Checkpoint, type Invocation, type Request, type Runtime } from './execution.js'
import { settle, startWorkflow } from './interpreter.js'
import { nextVisits } from './scheduler.js'

export type Host = Pick<Runtime, 'catalog' | 'finishHook'>
export type WorkflowSnapshot = {
  version: number
  program: Pick<Runtime, 'bundle' | 'pollTimeoutMs' | 'iterationBudget'>
  hasFinishHook: boolean
  groups: [string, readonly string[]][]
  root: Checkpoint
}
export type Visit = { status: 'ready' | 'reconcile' | 'paused'; request: Request }

// Snapshots are trusted engine state, never workflow input. A host must use a
// matching runtime and restore the same contract implementations.
function validateSnapshot({ version, program, root }: WorkflowSnapshot) {
  if (version !== 1) throw new Error('Unsupported workflow checkpoint version')
  const { bundle } = program
  if (!bundle.programs[bundle.entry]) throw new Error('Missing workflow entry')
  for (const branch of activeCheckpoints(root)) {
    const { frames, pending, delivery, run, sequence } = branch
    if (!Number.isSafeInteger(sequence) || sequence < 0 || (delivery && (!pending || (delivery !== 'paused' && delivery !== 'reconcile'))))
      throw new Error('Invalid workflow checkpoint state')
    for (const frame of frames) {
      const source = bundle.programs[frame.name]
      const code = frame.hook ? source?.hooks?.[frame.hook.name] : source?.steps
      if (!code || !Number.isInteger(frame.pc) || frame.pc < -1 || frame.pc > (frame.end ?? code.length) || (frame.end ?? 0) > code.length)
        throw new Error(`Invalid workflow frame for ${frame.name}`)
    }
    const current = frames.at(-1)
    if (pending) {
      const matches = current
        ? pending.workflow === current.name && pending.frame === current.id && pending.id === `${run}.${sequence}`
        : pending.operation.op === 'native' && pending.id === run && pending.frame === run
      if (!matches || branch.result) throw new Error('Invalid pending workflow request')
    } else if (!current && !branch.result) throw new Error('Missing active workflow frame')
  }
}

export class WorkflowRun {
  readonly #runtime: Runtime
  readonly #root: Checkpoint

  private constructor(runtime: Runtime, root: Checkpoint) {
    if (!Number.isSafeInteger(runtime.pollTimeoutMs) || runtime.pollTimeoutMs <= 0) throw new Error('Expected a positive polling timeout')
    this.#runtime = runtime
    this.#root = root
  }

  static start(
    runtime: Runtime,
    run: string,
    input: Value,
    options: Partial<Pick<Invocation, 'readonly' | 'selection'>> = {},
  ): WorkflowRun {
    const pinned = {
      ...runtime,
      bundle: structuredClone(runtime.bundle),
      catalog: { ...runtime.catalog, groups: structuredClone(new Map(runtime.catalog?.groups)) },
    }
    const { readonly = false, selection } = options
    return new WorkflowRun(pinned, startWorkflow(pinned, run, structuredClone(input), { readonly, selection: structuredClone(selection) }))
  }

  static resume(snapshot: WorkflowSnapshot, host: Host = {}): WorkflowRun {
    validateSnapshot(snapshot)
    if (snapshot.hasFinishHook !== !!host.finishHook) throw new Error('Workflow hook handler changed')
    const { program, groups, root } = structuredClone(snapshot)
    return new WorkflowRun({ ...program, finishHook: host.finishHook, catalog: { ...host.catalog, groups: new Map(groups) } }, root)
  }

  snapshot(): WorkflowSnapshot {
    const { bundle, pollTimeoutMs, iterationBudget, catalog } = this.#runtime
    return structuredClone({
      version: 1,
      program: { bundle, pollTimeoutMs, iterationBudget },
      hasFinishHook: !!this.#runtime.finishHook,
      groups: [...(catalog?.groups ?? [])],
      root: this.#root,
    })
  }

  // Save a snapshot before dispatch. Any issued request without a recorded
  // outcome must be reconciled, even when a sibling has already failed.
  next(capacity = 1, options?: { allReady?: boolean }): Visit[] | Result<Value> {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new Error('Expected positive workflow capacity')
    const outstanding: Visit[] = []
    // A simultaneous parent failure can unwind a child before the scheduler visits it.
    let stop: string | undefined
    for (const { delivery, pending, stop: reason } of activeCheckpoints(this.#root)) {
      stop ??= reason
      if (delivery && pending) outstanding.push({ status: delivery, request: pending })
    }
    if (outstanding.length) return structuredClone(outstanding)
    const batch = stop === undefined ? nextVisits(this.#runtime, this.#root, capacity) : err(stop)
    if (!Array.isArray(batch)) {
      this.#finish(batch)
      return structuredClone(batch)
    }
    // A parent can have work ready alongside a full set of sleeping children.
    const issued = options?.allReady ? batch : batch.slice(0, capacity)
    return issued.map(({ checkpoint, request }) => {
      checkpoint.delivery = 'reconcile'
      return { status: 'ready', request: structuredClone(request) }
    })
  }

  #issued(id: string): Checkpoint {
    for (const branch of activeCheckpoints(this.#root)) {
      if (branch.delivery && branch.pending?.id === id) return branch
    }
    throw new Error(`No outstanding workflow request ${id}`)
  }

  pause(id: string) {
    this.#issued(id).delivery = 'paused'
  }

  /** Release a paused request or one the host confirmed did not execute. */
  retry(id: string) {
    delete this.#issued(id).delivery
  }

  settle(id: string, result: Result<Value>) {
    const branch = this.#issued(id)
    if (!settle(branch, id, structuredClone(result))) throw new Error('Workflow request changed')
    delete branch.delivery
  }

  #finish(result: Result<Value>) {
    // A fatal decision in a child can leave its parent suspended at a join.
    this.#root.result = result
    this.#root.frames = []
    delete this.#root.stop
    delete this.#root.pending
    delete this.#root.delivery
  }

  cancel(reason = 'Workflow cancelled') {
    if (!this.#root.result) this.#finish(err(reason))
  }
}
