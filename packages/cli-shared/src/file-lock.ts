import { lstat, mkdir, mkdtemp, open, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { z } from 'zod'

const LOCK_TIMEOUT_MS = 30_000
const CLEANUP_AGE_MS = 600_000
const CLEANUP_INTERVAL_MS = 60_000

const lockDataSchema = z.object({ pid: z.number().int().positive(), acquiredAt: z.number().positive() })

function hasErrorCode(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' && codes.includes(error.code)
}

/**
 * Publish a nonempty lock directory atomically. Renaming it to a retained,
 * inode-specific recovery path lets only one contender retire that owner.
 */
export class FileLock {
  readonly #lockfilePath: string
  #attemptDirectory?: string
  static #lastCleanupTime = 0

  constructor(filePath: string) {
    this.#lockfilePath = `${filePath}.lock`
  }

  async #cleanupLegacyLocks(): Promise<void> {
    const now = Date.now()
    if (now - FileLock.#lastCleanupTime < CLEANUP_INTERVAL_MS) return
    FileLock.#lastCleanupTime = now

    const directory = dirname(this.#lockfilePath)
    const prefix = `${basename(this.#lockfilePath)}.`
    try {
      for (const file of await readdir(directory)) {
        if (!file.startsWith(prefix)) continue
        const match = /^(?:released|stale|invalid|corrupt)\.(\d+)$/.exec(file.slice(prefix.length))
        if (!match || now - Number(match[1]) <= CLEANUP_AGE_MS) continue

        try {
          await unlink(join(directory, file))
        } catch (error) {
          if (!hasErrorCode(error, 'ENOENT')) {
            console.warn(`[FileLock] Failed to delete old lock file ${file}: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
    } catch (error) {
      console.debug(`[FileLock] Cleanup encountered an error: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Try to acquire lock with retries
   * @throws Error if lock cannot be acquired after retries
   */
  async acquire(retries = 10, delay = 100): Promise<void> {
    if (!(await this.tryAcquire(retries, delay))) {
      throw new Error(`Cannot acquire lock after ${retries} retries (file: ${this.#lockfilePath})`)
    }
  }

  async tryAcquire(retries: number, delay: number): Promise<boolean> {
    const attempt = await mkdtemp(`${this.#lockfilePath}.pending-`)
    const candidate = join(attempt, 'owner')
    try {
      await mkdir(candidate, { mode: 0o700 })
      await writeFile(join(candidate, 'owner.json'), JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }), { mode: 0o600 })
      for (let i = 0; i < retries; i++) {
        try {
          // A published directory is always nonempty, so rename cannot replace it.
          await rename(candidate, this.#lockfilePath)
          this.#attemptDirectory = attempt
          return true
        } catch (error) {
          if (!hasErrorCode(error, 'EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR')) throw error
        }
        await this.#recoverAbandonedLock()
        if (delay && i < retries - 1) await new Promise((resolve) => setTimeout(resolve, delay))
      }
      return false
    } finally {
      if (this.#attemptDirectory !== attempt) await rm(attempt, { recursive: true, force: true })
    }
  }

  async #recoverAbandonedLock(): Promise<void> {
    try {
      const lock = await lstat(this.#lockfilePath)
      // Old releases used a regular JSON file at this same path.
      const ownerPath = lock.isDirectory() ? join(this.#lockfilePath, 'owner.json') : this.#lockfilePath
      await using record = await open(ownerPath, 'r')
      // Keep the observed record open so a released owner's inode cannot be reused.
      const stat = await record.stat({ bigint: true })
      const content = await record.readFile('utf8')
      let parsed: unknown
      try {
        parsed = JSON.parse(content)
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
      }
      const owner = lockDataSchema.safeParse(parsed)
      const acquiredAt = owner.success ? owner.data.acquiredAt : Number(stat.mtimeMs)
      if (Date.now() - acquiredAt <= LOCK_TIMEOUT_MS) return
      if (owner.success) {
        try {
          process.kill(owner.data.pid, 0)
          return
        } catch (error) {
          if (!hasErrorCode(error, 'ESRCH')) throw error
        }
      }
      const current = await lstat(ownerPath, { bigint: true })
      if (current.dev !== stat.dev || current.ino !== stat.ino) return
      // Retain this destination: another recovery leaves the same fence, so a
      // delayed contender cannot retire a newer owner's nonempty directory.
      await rename(this.#lockfilePath, `${this.#lockfilePath}.retired-${stat.dev}-${stat.ino}`)
    } catch (error) {
      if (!hasErrorCode(error, 'ENOENT', 'EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR')) throw error
    }
  }

  async release(): Promise<void> {
    const attempt = this.#attemptDirectory
    if (!attempt) return
    // Move the complete directory before deleting anything; never expose an empty
    // shared directory that an acquisition could replace during cleanup.
    await rename(this.#lockfilePath, join(attempt, 'owner'))
    this.#attemptDirectory = undefined
    await rm(attempt, { recursive: true, force: true })
    await this.#cleanupLegacyLocks()
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.release()
  }
}
