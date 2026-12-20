import type { Logger } from '@polka-codes/core'
import type { AutonomousAgent } from '../orchestrator'

type Agent = Pick<AutonomousAgent, 'stop' | 'cleanup'>

export class InterruptHandler {
  readonly #logger: Logger
  readonly #agent: Agent
  reason?: string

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
    this.reason = `Uncaught exception: ${error.message}`
  }

  #onRejection = (reason: unknown) => {
    this.#logger.error('UnhandledRejection', reason)
    this.reason = `Unhandled rejection: ${reason}`
  }

  #onSigint = () => this.#handleInterrupt('SIGINT')
  #onSigterm = () => this.#handleInterrupt('SIGTERM')

  async #handleInterrupt(signal: string): Promise<void> {
    if (this.reason) {
      this.#logger.warn('[Interrupt] Already interrupted, forcing exit')
      process.exit(1)
    }

    this.reason = `Received ${signal}`
    this.#logger.info(`\n[Interrupt] Received ${signal}, shutting down gracefully...`)
    try {
      await this.#agent.stop().finally(() => this.#agent.cleanup())
      this.#logger.info('[Interrupt] Shutdown complete')
      process.exit(0)
    } catch (error) {
      this.#logger.error('[Interrupt] Error during shutdown', error)
      process.exit(1)
    }
  }
}
