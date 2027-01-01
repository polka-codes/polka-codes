import type { Logger } from '@polka-codes/core'
import type { AutonomousAgent } from '../orchestrator'

type Agent = Pick<AutonomousAgent, 'stop' | 'cleanup'>

export class InterruptHandler {
  readonly #logger: Logger
  readonly #agent: Agent
  shutdown?: Promise<void>

  constructor(logger: Logger, agent: Agent) {
    this.#logger = logger
    this.#agent = agent
    process.on('SIGINT', this.#onSigint)
    process.on('SIGTERM', this.#onSigterm)
    process.on('uncaughtException', this.#onException)
    process.on('unhandledRejection', this.#onRejection)
  }

  dispose(): void {
    process.off('SIGINT', this.#onSigint)
    process.off('SIGTERM', this.#onSigterm)
    process.off('uncaughtException', this.#onException)
    process.off('unhandledRejection', this.#onRejection)
  }

  #onException = (error: Error) => {
    this.#logger.error('UncaughtException', error)
    return this.#shutdown('Uncaught exception', 1)
  }

  #onRejection = (reason: unknown) => {
    this.#logger.error('UnhandledRejection', reason)
    return this.#shutdown('Unhandled rejection', 1)
  }

  #onSigint = () => this.#shutdown('Received SIGINT', 0)
  #onSigterm = () => this.#shutdown('Received SIGTERM', 0)

  async #shutdown(reason: string, exitCode: number): Promise<void> {
    if (this.shutdown) {
      this.#logger.warn('[Interrupt] Already interrupted, forcing exit')
      process.exit(1)
    }

    this.#logger.info(`\n[Interrupt] ${reason}, shutting down...`)
    try {
      this.shutdown = this.#agent.stop().finally(() => this.#agent.cleanup())
      await this.shutdown
      this.#logger.info('[Interrupt] Shutdown complete')
      process.exit(exitCode)
    } catch (error) {
      this.#logger.error('[Interrupt] Error during shutdown', error)
      process.exit(1)
    }
  }
}
