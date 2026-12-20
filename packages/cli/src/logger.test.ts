import { expect, test } from 'bun:test'
import { Writable } from 'node:stream'
import { createLogger } from './logger'

test('log levels keep silent JSON output clean and route diagnostics to the selected stream', () => {
  function capture(verbose: number) {
    let output = ''
    const stream = new Writable({
      write(chunk, _encoding, done) {
        output += chunk.toString()
        done()
      },
    })
    const logger = createLogger({ verbose, stream })
    logger.debug('trace')
    logger.info('step %d', 2)
    logger.warn('warning')
    logger.error('failed', { code: 1 })
    stream.end()
    return output
  }
  const output = 'step 2\nwarning\nfailed { code: 1 }\n'
  expect(capture(-1)).toBe('')
  expect(capture(0)).toBe(output)
  expect(capture(1)).toBe(`trace\n${output}`)
})
