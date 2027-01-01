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

- Compile one named definition per document. Use a top-level `prompt`, a nonempty `steps` list or event `hooks`. The CLI's legacy `workflows:` map and YAML aliases are unsupported. Compilation checks operation syntax, expression bindings and loop structure without consulting the host.
- Link a qualified entry against definitions in the `repo`, `user`, `task` or `system` namespaces. The linker checks reachable calls, hooks, contracts and host capabilities. Use `loadWorkflows` with an asynchronous reader when the host loads definitions on demand.
- Supply named Zod schemas through `catalog.contracts`. Use `workflowContract(contract, contracts)` to validate concrete values. Linking checks literals and defers expressions such as `$input.path` to execution. A double dollar escapes a leading dollar in expression-valued fields.
- Register direct tools in `tools`. Agent tools default to that set unless `agentTools` is supplied. Prompts can narrow the workflow's tool list. A prompt's `skills` replaces the workflow default, including an empty list. Register the selected names in `catalog.skills`.
- Use `checkStep`, `checkModel` and `canPoll` for host policy. Linking cannot authorize a later operation. The host must check permissions at invocation and sandbox untrusted code.

## Compatibility

YAML is the authoring format. Keep the source and namespace together. A compiled `Program` contains line-numbered instructions, loop jumps and expression bindings. A linked bundle pins the reachable programs for its entry. Treat both as immutable and use them with the same package version. Recompile and relink from source when upgrading or changing catalogs. Serialized programs from other versions are outside this contract.
