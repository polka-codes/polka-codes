# @polka-codes/workflow

Validate a YAML workflow offline. The package parses expressions and scripts without executing them. It has no provider, agent or storage dependencies.

## Compile and link

```ts
import { compileWorkflow, linkWorkflows, type Definition } from '@polka-codes/workflow'

const sources = [
  `name: main
input: { path: string }
skills: [review]
steps:
  - repo/check: { path: $input.path }
    id: result
  - prompt: Explain the failure
    if: $result.failed
    skills: [explain]`,
  `name: check
input: { path: string }
output: { failed: boolean }
prompt: Check the file`,
]

const definitions = sources.map((source): Definition => {
  const result = compileWorkflow(source)
  if (!result.success) throw new Error(result.error)
  return { source: 'repo', program: result.data }
})

const linked = linkWorkflows('repo/main', definitions, { skills: new Set(['explain']) })
if (!linked.success) throw new Error(linked.error)
console.log(Object.keys(linked.data.programs))
```

Change the call to `repo/check: { path: 42 }` to see `repo/main: Line 5: Invalid input for repo/check`.

## Validation boundaries

- Compile one named definition per document. Use a top-level `prompt`, a nonempty `steps` list or event `hooks`. YAML aliases are unsupported. Compilation checks operation syntax, expression bindings and loop structure without consulting the host.
- Link a qualified entry against definitions in the `repo`, `user`, `task` or `system` namespaces. The linker checks reachable calls, hooks, contracts and host capabilities. Use `loadWorkflows` with an asynchronous reader when the host loads definitions on demand.
- Supply named Zod schemas through `catalog.contracts`. Use `workflowContract(contract, contracts)` to validate concrete values. Linking checks literals and defers expressions such as `$input.path` to execution. A double dollar escapes a leading dollar in expression-valued fields.
- Register direct tools in `tools`. Agent tools default to that set unless `agentTools` is supplied. Prompts can narrow the workflow's tool list. A prompt's `skills` replaces the workflow default, including an empty list. Register the selected names in `catalog.skills`. If neither level declares skills, the prompt leaves them undefined so the host can inherit its defaults.
- Use `checkStep`, `checkModel` and `canPoll` for host policy. Linking cannot authorize a later operation. The host must check permissions at invocation and sandbox untrusted code.

### Checking generated definitions

Before a host can resolve dependencies, it can check a generated definition locally. Check entry names with `qualifiedName.test(name)`. Use `agentTools(program.tools, catalog)` to resolve the allowed tools, then `promptAgentTools(step, allowed, catalog)` for each prompt. Use `validateWorkflowOutput(program, contracts)` to check the declared output and return template. These helpers throw on invalid definitions. Link the full graph before running it.

For an entry with an input contract, validate `callInput(program.input, argument)` against `workflowContract(program.input, contracts)`. This matches the runtime's handling of omitted arguments for object contracts.

## Iterate over models

A host can offer several distinct models for a tier. This example takes a diff as `input.task`, asks up to three models to review it independently and passes their reports to one final prompt.

```yaml
name: collaborative-review
input: { task: string }
steps:
  - each: { models: advanced, limit: 3 }
    async: true
    id: reviews
    do:
      - prompt: Review the supplied diff independently. Cite evidence for each defect.
        input: $input.task
  - prompt: Verify the reports against the diff, resolve disagreements and remove duplicates.
    input: { diff: $input.task, reviews: $reviews }
return: $
```

Use a literal tier (`lite`, `standard`, `advanced` or `vision`) and a positive integer limit. The host controls concurrency through `next(capacity)`. Reading `$reviews` waits for the branches and preserves selection order. Omit `async` for serial execution. Both `$item` and `$index` expose only the zero-based ordinal.

Prompts and calls inherit the iteration's choice, including through ordinary loops and child workflows. A child workflow's default yields to this choice. An explicit prompt or call model clears the binding even for the same tier. An effort-only override retains it. Nested model loops temporarily replace the choice. Hooks keep their owner's selection.

### Host contract

1. Declare supported tiers at link time, for example `catalog.modelTiers = new Set(['advanced'])`. Hosts without this capability reject model loops before execution. The CLI supports all four tiers through [local configuration](../../README.md#review-a-diff-with-multiple-models).
2. Handle the new `selectModels` operation in the request switch. Once per loop entry, filter eligible routes, deduplicate by underlying model and take up to `operation.limit` in priority order for `operation.tier`. Settle with an ordered array of distinct, nonblank, opaque references. If none qualify, return an actionable error. The engine rejects empty, malformed or oversized lists.
3. Honor `operation.selection.modelRef` for prompts and `operation.invocation.selection?.modelRef` for native calls. Keep the mapping private and stable across resume. Reconcile an outstanding selection by request ID like other operations. If a pinned model becomes unavailable or unauthorized, fail explicitly. Keep references and credentials out of logs, public results and error messages.

## Compatibility

YAML is the authoring format. Keep the source and namespace together. A compiled `Program` contains line-numbered instructions, loop jumps and expression bindings. A linked bundle pins the reachable programs for its entry. Treat both as immutable and use them with the same package version. Recompile and relink from source when upgrading or changing catalogs. Serialized programs from other versions are outside this contract.

## Resumable execution

Import `@polka-codes/workflow/runtime` separately. The interpreter and scheduler follow the Polka Codes App implementation in `src/lib/workflows/dynamic/`. The shared runtime leaves storage, credentials, approvals, tools and model calls with the host.

Save this example as `resume.ts` in a consumer and run `bun resume.ts`. It simulates a host restart after a confirmed write and a pause for confirmation.

```ts
import { compileWorkflow, linkWorkflows } from '@polka-codes/workflow'
import { WorkflowRun } from '@polka-codes/workflow/runtime'

const source = compileWorkflow(`name: publish
steps:
  - tool: save
    id: draft
  - confirm: Publish the saved draft
return: $draft`)
if (!source.success) throw new Error(source.error)
const catalog = { tools: new Set(['save']) }
const linked = linkWorkflows('repo/publish', [{ source: 'repo', program: source.data }], catalog)
if (!linked.success) throw new Error(linked.error)

let run = WorkflowRun.start({ bundle: linked.data, catalog, pollTimeoutMs: 60000 }, 'example', null)
const writes = new Map<string, string>()
for (;;) {
  const batch = run.next()
  if (!Array.isArray(batch)) {
    if (!batch.success) throw new Error(batch.error)
    console.log(batch.data, writes.size) // draft-1 1
    break
  }
  const [{ status, request }] = batch
  const { id, operation } = request
  if (status !== 'ready') throw new Error(`Unresolved request ${id}`)
  if (operation.op === 'tool' && operation.tool === 'save') {
    // A durable host saves the pending request before making this write.
    writes.set(id, 'draft-1')
    run.settle(id, { success: true, data: 'draft-1' })
  } else if (operation.op === 'confirm') {
    run.pause(id)
    run = WorkflowRun.resume(run.snapshot(), { catalog })
    run.settle(id, { success: true, data: true }) // simulated approval
  } else throw new Error(`Unexpected operation ${operation.op}`)
  run = WorkflowRun.resume(run.snapshot(), { catalog })
}
```

### Host responsibilities

- Start a specialist with `WorkflowRun.start(runtime, id, input, { readonly: true, selection })` to restrict the entry and supply its initial model selection. The linked bundle still determines its entry and policies.
- Assign a unique run ID and give one owner control of a run at a time. Call `next(capacity)` with a positive integer (default 1). Only dispatch **ready** requests. Check cancellation, permissions, read-only and polling restrictions before each effect. Use capacity 1 for serial operation. The engine waits for outstanding requests before issuing another batch.
- To prioritize work across all runnable branches, use `next(capacity, { allReady: true })`. Capacity still limits child launches, but the returned batch can be larger. Release every deferred request with `retry(id)` before saving or dispatching the selected work. Use `activeCheckpoints(snapshot.root)` to inspect pending branches and active frames. When a sibling is interrupted, `request.tolerate` indicates that the current call or step handles ordinary failures. Settle those alongside successes. A later `await` can have its own handler. Never settle an uncertain effect as a handled error.
- Persist `snapshot()` atomically **before dispatch** and after each `settle(id, result)`. Use request IDs for idempotency or durable receipts. An issued request without a recorded outcome returns as **reconcile**. Look up its receipt and settle the result. Use `retry(id)` only when the host knows the operation did not run. If completion is uncertain, leave it unresolved. The engine cannot guarantee exactly-once external writes.
- Use `pause(id)` for an outstanding decision and save the snapshot. A **paused** request stays paused across restarts. Settle the user's answer or release undispatched work with `retry(id)`. A failed operation takes `{ success: false, error }`. Use `cancel(reason)` for terminal cancellation, including during a local-work `check`. The host must stop or reconcile in-flight effects separately.
- Run scripts and complex expressions in a sandbox using the supplied bindings. Return JSON values. Supply epoch milliseconds for `now`, honor `sleep` deadlines, return a positive occurrence count for `hook` and settle a successful `check` with null. For `limit`, return true for one more attempt or false to stop the entire run. A declined confirmation or retry remains terminal inside an asynchronous child even with `onError: continue`. Reconcile outstanding requests before expecting the final result. When `canGuide` is true, `{ action: 'retry', instruction: '...' }` gives the next attempt guidance. Only select `iterationBudget: 'host'` when the host enforces its own budget for loops without explicit limits.

### Checkpoint compatibility

Version 1 snapshots are structured-cloneable data. Use trusted storage that preserves the object graph. Shared values can expand considerably if flattened to JSON. Treat snapshots as sensitive internal state and enforce host storage limits. Never load snapshots from YAML, model output or other untrusted sources.

Resume with the same package version and equivalent host contracts and hook callbacks. The snapshot pins the linked programs, tool groups, polling timeout, loop policy and active execution state. Restore with `WorkflowRun.resume(snapshot, host)` without recompiling source. Unsupported versions and inconsistent frame or request identities fail before dispatch. Application session snapshots are a separate format.
