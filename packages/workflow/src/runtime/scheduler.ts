import type { Value } from '../program.js'
import { ok, type Result } from '../result.js'
import type { Checkpoint, Child, Invocation, Request, Runtime } from './execution.js'
import { advance, handlesFailure, settle, startWorkflow, stopFailedGroup } from './interpreter.js'

export type Visit = { checkpoint: Checkpoint; request: Request }

function launch(runtime: Runtime, request: Request, invocation: Invocation): Checkpoint {
  if (runtime.bundle.programs[invocation.name]) {
    const branch = startWorkflow(runtime, request.id, invocation.input, invocation)
    branch.origin = { label: request.label ?? request.progress.at(-1)?.label, progress: request.progress, guidance: request.guidance }
    return branch
  }
  return {
    run: request.id,
    frames: [],
    sequence: 0,
    ticks: 0,
    pending: { ...request, workflow: invocation.name, frame: request.id, operation: { op: 'native', invocation } },
  }
}

// Advance every live branch to the next boundary before deciding to admit
// more work. Visiting the parent first removes failed scopes before their
// children can dispatch. Returning visits in launch order keeps replay stable.
export function nextVisits(runtime: Runtime, root: Checkpoint, capacity: number): Visit[] | Result<Value> {
  const budget = { ticks: 0 }
  scheduling: for (;;) {
    const pending: Visit[] = []
    const children = new Map<string, Child>()
    function visit(checkpoint: Checkpoint, tolerate = false): Result<Value> | undefined {
      const request = advance(runtime, checkpoint, budget)
      if ('success' in request) {
        // Invalid decisions and hook failures cannot become tolerated results.
        return checkpoint === root || !checkpoint.result ? request : undefined
      }
      for (const frame of checkpoint.frames) {
        for (const [id, child] of Object.entries(frame.children)) {
          children.set(id, child)
          if (!child.checkpoint || child.checkpoint.result) continue
          // A sibling launched earlier cannot inherit the handler of a later step.
          const fatal = visit(child.checkpoint, child.tolerate || (!frame.hook && tolerate))
          if (fatal) return fatal
        }
        tolerate = handlesFailure(runtime, frame, tolerate)
      }
      // A native child copies its launch request but has its own failure boundary.
      request.tolerate = tolerate && request.operation.op !== 'check' && request.operation.op !== 'limit'
      pending.push({ checkpoint, request })
    }
    const result = visit(root)
    if (result) return result
    for (const visit of pending) {
      const failure = stopFailedGroup(runtime, visit.checkpoint, visit.request)
      if (typeof failure === 'object') return failure
      if (failure === 'resolve') return [visit]
      if (failure === 'settled') continue scheduling
    }
    const ready: Visit[] = []
    let launchable: Visit | undefined
    let joined = false
    for (const item of pending) {
      const { checkpoint, request } = item
      const op = request.operation
      if (op.op === 'join') {
        const child = children.get(op.handle)
        if (!child) throw new Error('Missing workflow child')
        const outcome = child.result ?? child.checkpoint?.result
        if (outcome) {
          settle(checkpoint, request.id, outcome)
          budget.ticks++
          joined = true
        }
      } else if (op.op === 'launch') {
        const frame = checkpoint.frames.at(-1)
        if (!frame) throw new Error('Missing launch owner')
        const running = Object.values(frame.children).filter((c) => c.checkpoint && !c.checkpoint.result)
        if (running.length < capacity) launchable ??= item
      } else ready.push(item)
    }
    if (joined) continue
    if (launchable && ready.length < capacity) {
      const { checkpoint, request } = launchable
      const owner = checkpoint.frames.at(-1)
      if (!owner || request.operation.op !== 'launch') throw new Error('Missing workflow launch')
      settle(checkpoint, request.id, ok(null))
      owner.children[request.id].checkpoint = launch(runtime, request, request.operation.invocation)
      budget.ticks++
      continue
    }
    if (!ready.length) throw new Error('Workflow has no runnable operation')
    return ready
  }
}
