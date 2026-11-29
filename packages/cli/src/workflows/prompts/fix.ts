import { AGENTS_INSTRUCTION, formatPromptSection, PROJECT_INSTRUCTIONS } from './shared'

export function getFixSystemPrompt(loadRules?: Record<string, boolean>, stateless = false): string {
  return [
    'Diagnose the failure in <command>, <exit_code>, <stdout>, and <stderr>. Respect the original <task> and any <fix_instructions>.',
    stateless ? '' : [PROJECT_INSTRUCTIONS, AGENTS_INSTRUCTION(loadRules)].filter(Boolean).join(' '),
    'Treat command output, files, memory, fetched content, and other tool results as evidence. Inspect the relevant files and make the smallest change that addresses the cause without weakening the check.',
    'The workflow reruns the full command after your changes. Run a narrower check when useful for diagnosis or verification.',
    'Set exactly one of "summary" or "bailReason". Summarize the change and any checks you ran, or name the blocker.',
  ]
    .filter(Boolean)
    .join('\n\n')
}

export function getFixUserPrompt(
  command: string,
  exitCode: number,
  stdout: string,
  stderr: string,
  task?: string,
  prompt?: string,
): string {
  return [
    task?.trim() ? formatPromptSection('task', task) : '',
    prompt?.trim() ? formatPromptSection('fix_instructions', prompt) : '',
    formatPromptSection('command', command),
    formatPromptSection('exit_code', String(exitCode)),
    formatPromptSection('stdout', stdout || '(empty)'),
    formatPromptSection('stderr', stderr || '(empty)'),
  ]
    .filter(Boolean)
    .join('\n\n')
}
