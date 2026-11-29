import { Command } from 'commander'
import { createLogger } from '../logger'
import { createPolkaCodesMcpServer, startStdioServer } from '../mcp-server/sdk-server'
import { createPolkaCodesServerTools } from '../mcp-server/tools'
import type { CliOptions } from '../options'

export const mcpServerCommand = new Command('mcp-server')
  .description('Start polka-codes as an MCP server')
  .configureHelp({ showGlobalOptions: true })
  .action(async (_options: unknown, command: Command) => {
    const { baseDir, config, apiProvider, model, apiKey, verbose, silent } = command.optsWithGlobals<CliOptions>()
    if (baseDir) process.chdir(baseDir)
    const logger = createLogger({ verbose: silent ? -1 : verbose, stream: process.stderr })
    const tools = createPolkaCodesServerTools(logger)
    const configPaths = typeof config === 'string' ? [config] : config
    const server = createPolkaCodesMcpServer(tools, logger, { provider: apiProvider, model, apiKey }, configPaths)

    await startStdioServer(server, logger)

    const shutdown = async () => {
      process.off('SIGINT', shutdown)
      process.off('SIGTERM', shutdown)
      const timeout = setTimeout(() => {
        logger.error('Timed out stopping the MCP server.')
        process.exit(1)
      }, 5000)
      try {
        await server.close()
      } catch (error) {
        logger.error('Error closing the MCP server:', error)
        process.exitCode = 1
      } finally {
        clearTimeout(timeout)
      }
    }

    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
  })
