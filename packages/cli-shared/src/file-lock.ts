import { lstat, mkdir, mkdtemp, open, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { z } from 'zod'

const lockDataSchema = z.object({ pid: z.number().int().positive(), acquiredAt: z.number().positive() })

function hasErrorCode(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' && codes.includes(error.code)
}

/**
 * Publish a nonempty lock directory atomically. Renaming it to a retained,
 * inode-specific recovery path lets only one contender retire that owner.
 */
export class FileLock {
  #lockfilePath: string
  #attemptDirectory?: string
  private static readonly LOCK_TIMEOUT = 30000
  private static readonly CLEANUP_AGE = 600000 // 10 minutes - cleanup old lock files
  private static lastCleanupTime = 0
  private static readonly CLEANUP_THROTTLE = 60000 // Throttle cleanup to once per minute

  constructor(dbPath: string) {
    this.#lockfilePath = `${dbPath}.lock`
  }

  /**
   * Reset the cleanup throttle. For testing purposes only.
   */
  static resetCleanupThrottle(): void {
    FileLock.lastCleanupTime = 0
  }

  /**
   * Clean up old lock files (.released.*, .stale.*, .invalid.*, .corrupt.*)
   * Only removes files older than CLEANUP_AGE (10 minutes by default)
   * This method is safe to call multiple times concurrently
   * Cleanup is throttled to run at most once per minute to avoid performance impact
   * @param force - Skip throttling and force cleanup (for testing)
   */
  static async cleanupOldLockFiles(dbPath: string, maxAge = FileLock.CLEANUP_AGE, force = false): Promise<void> {
    // Throttle cleanup to avoid performance impact on high-throughput scenarios
    const now = Date.now()
    if (!force && now - FileLock.lastCleanupTime < FileLock.CLEANUP_THROTTLE) {
      return
    }
    FileLock.lastCleanupTime = now

    try {
      const lockDir = dirname(dbPath)
      const dbBaseName = basename(dbPath)
      const files = await readdir(lockDir)

      const now = Date.now()

      for (const file of files) {
        // Match lock file patterns: {dbBaseName}.lock.released.*, etc.
        // Use strict prefix check to avoid matching db.sqlite-wal when looking for db.sqlite.lock.*
        if (!file.startsWith(`${dbBaseName}.lock.`)) {
          continue
        }

        const match = file.match(/\.lock\.(released|stale|invalid|corrupt)\.(\d+)$/)
        if (!match) {
          continue
        }

        const filePath = resolve(lockDir, file)
        const timestamp = Number.parseInt(match[2], 10)
        const age = now - timestamp

        // Only remove files older than maxAge
        if (age > maxAge) {
          try {
            await unlink(filePath)
          } catch (error) {
            // Ignore errors - file might have been deleted by another process
            const errorCode = (error as NodeJS.ErrnoException)?.code
            if (errorCode !== 'ENOENT') {
              console.warn(`[FileLock] Failed to delete old lock file ${file}: ${error instanceof Error ? error.message : String(error)}`)
            }
          }
        }
      }
    } catch (error) {
      // Silently ignore cleanup errors - this is a maintenance task, not critical
      console.debug(`[FileLock] Cleanup encountered an error: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Try to acquire lock with retries
   * @throws Error if lock cannot be acquired after retries
   */
  async acquire(retries = 10, delay = 100): Promise<void> {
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
          return
        } catch (error) {
          if (!hasErrorCode(error, 'EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR')) throw error
        }
        await this.#recoverAbandonedLock()
        if (i < retries - 1) await new Promise((resolve) => setTimeout(resolve, delay))
      }
      throw new Error(`Cannot acquire lock after ${retries} retries (file: ${this.#lockfilePath})`)
    } finally {
      if (this.#attemptDirectory !== attempt) await rm(attempt, { recursive: true, force: true })
    }
  }

  async #recoverAbandonedLock(): Promise<void> {
    try {
      const lock = await lstat(this.#lockfilePath)
      // Old releases used a regular JSON file at this same path.
      const ownerPath = lock.isDirectory() ? join(this.#lockfilePath, 'owner.json') : this.#lockfilePath
      const record = await open(ownerPath, 'r')
      try {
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
        if (Date.now() - acquiredAt <= FileLock.LOCK_TIMEOUT) return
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
      } finally {
        await record.close()
      }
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
    await FileLock.cleanupOldLockFiles(this.#lockfilePath.slice(0, -5))
  }
}
