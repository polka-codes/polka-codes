import { Console } from 'node:console'
import type { Writable } from 'node:stream'
import { type TaskEvent, TaskEventKind, type UsageMeter } from '@polka-codes/core'
import chalk from 'chalk'
import { simplifyToolParameters } from './parameterSimplifier.js'

type ToolStat = { calls: number; success: number; errors: number }
export type ToolCallStats = Map<string, ToolStat>

// Direct cli-shared callers can aggregate multiple printers. Workflows supply their own totals.
const defaultTotals: ToolCallStats = new Map()

export function logToolCallStats(stream: Writable, statsMap: Map<string, ToolStat>, title: string) {
  const customConsole = new Console(stream, stream) as globalThis.Console
  customConsole.log(`\n\n======== ${title} ========`)
  if (statsMap.size > 0) {
    const tableData = [...statsMap.entries()].map(([tool, stats]) => {
      const successRate = stats.calls > 0 ? (stats.success / stats.calls) * 100 : 0
      return {
        'Tool Name': tool,
        Calls: stats.calls,
        Success: stats.success,
        Errors: stats.errors,
        'Success Rate': `${successRate.toFixed(2)}%`,
      }
    })
    customConsole.table(tableData)
  } else {
    customConsole.log('No tools were called.')
  }
}

export function logGlobalToolCallStats(stream: Writable, verbose = 0, totals: ToolCallStats = defaultTotals) {
  if (verbose >= 0) logToolCallStats(stream, totals, 'Global Tool Call Stats')
}

export const printEvent = (
  verbose: number,
  usageMeter: UsageMeter,
  stream: Writable = process.stdout,
  totals: ToolCallStats = defaultTotals,
) => {
  if (verbose < 0) {
    return (_event: TaskEvent) => {}
  }
  const taskToolCallStats: ToolCallStats = new Map()
  function count(tool: string, field: keyof ToolStat) {
    for (const stats of [taskToolCallStats, totals]) {
      const entry = stats.get(tool) ?? { calls: 0, success: 0, errors: 0 }
      entry[field]++
      stats.set(tool, entry)
    }
  }
  const customConsole = new Console(stream, stream) as globalThis.Console
  let hadReasoning = false
  let hasText = false
  const write = stream.write.bind(stream)
  return (event: TaskEvent) => {
    switch (event.kind) {
      case TaskEventKind.StartTask:
        taskToolCallStats.clear()
        if (verbose > 2) {
          customConsole.log(`\n====== System Prompt ======\n${event.systemPrompt}`)
          customConsole.log('\n\n================\n')
        }
        break
      case TaskEventKind.StartRequest:
        hasText = false
        if (verbose > 0) {
          customConsole.log('\n\n======== New Request ========\n')
        }

        if (verbose > 1) {
          for (const message of event.userMessage) {
            const userMessage = message.content
            if (typeof userMessage === 'string') {
              customConsole.log(userMessage)
            } else {
              for (const content of userMessage) {
                switch (content.type) {
                  case 'text':
                    customConsole.log(content.text)
                    break
                  case 'image':
                    if (content.image instanceof URL) {
                      customConsole.log(chalk.yellow(`[Image content from URL: ${content.image}]`))
                    } else {
                      customConsole.log(chalk.yellow(`[Image content: ${content.mediaType}]`))
                    }
                    break
                  case 'file':
                    customConsole.log(chalk.yellow(`[File name: ${content.filename}, type: ${content.mediaType}]`))
                    break
                  case 'tool-call':
                    customConsole.log(chalk.yellow(`[Tool call: ${content.toolName}]`))
                    break
                  case 'tool-result':
                    customConsole.log(chalk.yellow(`[Tool result: ${content.toolName}]`))
                    if (verbose > 1) {
                      customConsole.log(content.output)
                    }
                    break
                  case 'reasoning':
                    break
                }
              }
            }
          }
          customConsole.log('\n\n======== Request Message Ended ========\n')
        }
        break
      case TaskEventKind.EndRequest:
        if (verbose > 0) {
          customConsole.log('\n\n======== Request Ended ========\n')
        }

        if (verbose === 0 && hasText) {
          write('\n\n')
        }

        if (verbose > 1) {
          customConsole.log(usageMeter.getUsageText())
        }

        break
      case TaskEventKind.Text: {
        if (hadReasoning) {
          write('\n\n')
          hadReasoning = false
        }
        if (event.newText.trim().length > 0) {
          hasText = true
        }
        write(event.newText)
        break
      }
      case TaskEventKind.Reasoning: {
        if (verbose > 0) {
          write(chalk.dim(event.newText))
          hadReasoning = true
        }
        break
      }
      case TaskEventKind.ToolUse: {
        if (verbose > 0) {
          const params = verbose > 1 ? event.params : simplifyToolParameters(event.tool, event.params)
          customConsole.log(chalk.yellow('\n\nTool use:', event.tool), params)
        }
        count(event.tool, 'calls')
        break
      }
      case TaskEventKind.ToolReply: {
        count(event.tool, 'success')
        break
      }
      case TaskEventKind.ToolError: {
        customConsole.error(chalk.red('\n\nTool error:', event.tool))
        customConsole.error(event.error)
        count(event.tool, 'errors')
        break
      }
      case TaskEventKind.UsageExceeded:
        customConsole.log('\n\n======= Usage Exceeded ========\n')
        break
      case TaskEventKind.EndTask:
        customConsole.log('\n\n======== Task Ended ========\n')
        customConsole.log('Reason:', event.exitReason.type)
        switch (event.exitReason.type) {
          case 'Error': {
            const { error } = event.exitReason
            customConsole.error(chalk.red(`Workflow failed: ${error.message}`))
            if (verbose > 0 && error.stack) {
              customConsole.error(chalk.red(error.stack))
            }
            break
          }
        }
        if (verbose > 0) {
          logToolCallStats(stream, taskToolCallStats, 'Task Tool Call Stats')
        }
        taskToolCallStats.clear()
        break
    }
  }
}
