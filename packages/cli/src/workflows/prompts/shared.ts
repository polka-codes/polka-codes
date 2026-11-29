export function getRuleFiles(loadRules?: Record<string, boolean>): string[] {
  return Object.entries({ 'AGENTS.md': true, 'CLAUDE.md': true, ...loadRules })
    .filter(([, enabled]) => enabled)
    .map(([fileName]) => fileName)
}

export function formatPromptSection(tag: string, content: string): string {
  return `<${tag}>\n${content}${content.endsWith('\n') ? '' : '\n'}</${tag}>`
}

export const PROJECT_INSTRUCTIONS = 'Follow the supplied <project_instructions> and <rules> sections for repository conventions.'

export function getProjectInstructions(loadRules?: Record<string, boolean>): string {
  const enabledFiles = getRuleFiles(loadRules)
  if (enabledFiles.length === 0) {
    return PROJECT_INSTRUCTIONS
  }

  return `${PROJECT_INSTRUCTIONS} For affected subdirectories, check for applicable ${enabledFiles.join(', ')} files between the repository root and those paths. Reuse the root instructions already supplied and apply more specific instructions in their scope.`
}
