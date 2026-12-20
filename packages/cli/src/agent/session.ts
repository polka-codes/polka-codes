import { mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileLock } from '@polka-codes/cli-shared'

export async function acquireSession(sessionId: string): Promise<FileLock> {
  const directory = join(tmpdir(), 'polka-agent-locks')
  await mkdir(directory, { recursive: true })
  const lock = new FileLock(join(directory, sessionId))
  // Allow one immediate retry if the first attempt recovered an abandoned lock.
  if (!(await lock.tryAcquire(2, 0))) {
    throw new Error(`Session conflict: ${sessionId} - Session is already active`)
  }
  return lock
}
