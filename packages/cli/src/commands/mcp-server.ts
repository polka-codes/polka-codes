import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { Command } from 'commander'
import { createLogger } from '../logger'
import { createPolkaCodesMcpServer } from '../mcp-server/sdk-server'
import { polkaCodesTools } from '../mcp-server/tools'
import type { CliOptions } from '../options'

export const mcpServerCommand = new Command('mcp-server')
  .description('Start polka-codes as an MCP server')
  .configureHelp({ showGlobalOptions: true })
  .action(async (_options: unknown, command: Command) => {
    const { config, apiProvider, model, apiKey, verbose, silent } = command.optsWithGlobals<CliOptions>()
    const logger = createLogger({ verbose: silent ? -1 : verbose, stream: process.stderr })
    const server = createPolkaCodesMcpServer(polkaCodesTools, {
      logger,
      defaultProvider: { provider: apiProvider, model, apiKey },
      configPaths: typeof config === 'string' ? [config] : config,
    })

    await server.connect(new StdioServerTransport())
    logger.info('MCP server running on stdio using official SDK')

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
