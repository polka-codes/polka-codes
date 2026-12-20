import {
  executeCommand,
  type FullToolInfo,
  fetchUrl,
  listFiles,
  readBinaryFile,
  readFile,
  removeFile,
  renameFile,
  replaceInFile,
  searchFiles,
  writeToFile,
} from '@polka-codes/core'
import type { BaseWorkflowInput } from './workflow.utils'

export const codingTools: readonly FullToolInfo[] = [
  readFile,
  writeToFile,
  replaceInFile,
  searchFiles,
  listFiles,
  executeCommand,
  fetchUrl,
  readBinaryFile,
  removeFile,
  renameFile,
]

export function getAdditionalTools(additionalTools: BaseWorkflowInput['additionalTools'], readonly = false): FullToolInfo[] {
  const tools = additionalTools?.search ? [additionalTools.search] : []
  // MCP tools have no trusted readonly policy.
  if (!readonly && additionalTools?.mcpTools) tools.push(...additionalTools.mcpTools)
  return tools
}
