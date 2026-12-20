import type { Writable } from 'node:stream'
import { formatWithOptions } from 'node:util'
import type { Logger } from '@polka-codes/core'

export type { Logger }

const noop = () => {}

export function createLogger({ verbose = 0, stream = process.stderr }: { verbose?: number; stream?: Writable }): Logger {
  const colors = 'isTTY' in stream && stream.isTTY === true
  const write = (...args: unknown[]) => {
    stream.write(`${formatWithOptions({ colors }, ...args)}\n`)
  }
  const log = verbose < 0 ? noop : write
  return { debug: verbose >= 1 ? write : noop, info: log, warn: log, error: log }
}
