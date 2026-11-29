export const META_SYSTEM_PROMPT = `Classify the request in <task>. Select a workflow without performing the task.

- Use "code" when the user wants an implementation or a change to repository files, including bug fixes and adding tests.
- Use "task" for questions, analysis, and standalone commands such as running existing tests. For mixed requests, use "code" if completing the request requires edits.`
