import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DatabaseStats, IMemoryStore, MemoryConfig, MemoryEntry, MemoryOperation, MemoryQuery } from '@polka-codes/core'
import { DEFAULT_MEMORY_CONFIG, memoryPrioritySchema, resolveHomePath } from '@polka-codes/core'
import initSqlJs, { type Database, type SqlJsStatic } from 'sql.js'
import { FileLock } from './file-lock.js'
import { isWithinDirectory } from './utils/paths.js'

// Re-export types from core for convenience
export type { MemoryEntry, MemoryOperation, MemoryQuery }

// Check for a WASM file beside the CommonJS entrypoint before using the module
// directory. Bun replaces import.meta.url with a source URL in CommonJS bundles.
const moduleWasmPath = resolve(dirname(fileURLToPath(import.meta.url)), 'sql-wasm.wasm')
const mainModulePath = createRequire(import.meta.url).main?.filename
const mainModuleWasmPath = mainModulePath ? resolve(dirname(mainModulePath), 'sql-wasm.wasm') : null
const bundledWasmPath = mainModuleWasmPath && existsSync(mainModuleWasmPath) ? mainModuleWasmPath : moduleWasmPath
const hasBundledWasm = existsSync(bundledWasmPath)

async function getSqlJs(): Promise<SqlJsStatic> {
  try {
    // sql.js shares its initialization promise across calls.
    return await initSqlJs({
      locateFile: (filename: string, prefix: string) => (hasBundledWasm ? bundledWasmPath : prefix + filename),
    })
  } catch (error) {
    throw new Error(
      `Failed to initialize sql.js: ${error instanceof Error ? error.message : String(error)}\n\n` +
        `Attempted to locate WASM at:\n` +
        `  - ${bundledWasmPath}\n\n` +
        `If you're developing, run: bun run build in packages/cli-shared`,
      { cause: error },
    )
  }
}

const sortColumns = {
  created: 'created_at',
  updated: 'updated_at',
  accessed: 'last_accessed',
  name: 'name',
} as const

function escapeLike(text: string): string {
  return text.replace(/[\\_%]/g, '\\$&')
}

function nonempty(value: string, field: string): string {
  const trimmed = value.trim()
  if (!trimmed) throw new Error(`${field} cannot be empty`)
  return trimmed
}

const transactionOwner = new AsyncLocalStorage<symbol>()

type WriteTransaction = {
  owner: symbol
  failure?: { error: unknown }
}

export class MemoryRenameError extends Error {}

export class SQLiteMemoryStore implements IMemoryStore {
  #snapshot?: Promise<Database>
  readonly configuredPath: string
  readonly #currentScope: string
  #transaction?: WriteTransaction
  #writerReady = Promise.resolve()

  constructor(config: MemoryConfig, scope: string) {
    this.configuredPath = config.path || DEFAULT_MEMORY_CONFIG.path
    this.#currentScope = scope
  }

  #getDatabase(lockedPath?: string): Promise<Database> {
    if (!this.#snapshot) {
      const snapshot = this.#loadDatabase(lockedPath).catch((error) => {
        if (this.#snapshot === snapshot) this.#snapshot = undefined
        throw error
      })
      this.#snapshot = snapshot
    }
    return this.#snapshot
  }

  async #loadDatabase(lockedPath?: string): Promise<Database> {
    const dbPath = lockedPath ?? this.#resolvePath()
    const SqlJs = await getSqlJs()
    let dbData: Uint8Array | undefined
    try {
      dbData = await readFile(dbPath)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    }

    const openDatabase = (data?: Uint8Array): Database => {
      if (data && (data.length < 16 || new TextDecoder().decode(data.subarray(0, 16)) !== 'SQLite format 3\0')) {
        throw new Error('Invalid SQLite database header')
      }
      const db = new SqlJs.Database(data)
      try {
        this.#configurePragmas(db)
        this.#checkIntegrity(db)
        this.#initializeSchema(db)
        return db
      } catch (error) {
        db.close()
        throw error
      }
    }

    try {
      return openDatabase(dbData)
    } catch (error) {
      const corruption =
        error instanceof Error &&
        [
          'Invalid SQLite database header',
          'file is not a database',
          'database disk image is malformed',
          'Database integrity check failed',
        ].includes(error.message)
      if (!lockedPath || !dbData || !corruption) throw error
      // Only the outer write transaction requests recovery; it owns the file lock.
      const backupPath = `${dbPath}.corrupted.${randomUUID()}`
      await rename(dbPath, backupPath)
      console.warn(`[SQLiteMemoryStore] Backed up corrupted database to: ${backupPath}`)
      return openDatabase()
    }
  }

  async #saveDatabase(db: Database, lockedPath: string): Promise<void> {
    const tempPath = `${lockedPath}.tmp`
    try {
      await writeFile(tempPath, db.export(), { mode: 0o600 })
      await rename(tempPath, lockedPath)
    } catch (error) {
      // A failed save leaves the committed in-memory snapshot ahead of disk.
      console.error('[SQLiteMemoryStore] Failed to save database after commit, closing:', error)
      await this.close()
      throw error
    }
  }

  #configurePragmas(db: Database): void {
    db.run('PRAGMA synchronous = NORMAL')
    db.run('PRAGMA busy_timeout = 5000')
    db.run('PRAGMA foreign_keys = ON')
    db.run('PRAGMA temp_store = MEMORY')
  }

  #checkIntegrity(db: Database): void {
    const results = db.exec('PRAGMA quick_check')
    if (results[0]?.values.length !== 1 || results[0]?.values[0]?.[0] !== 'ok') {
      throw new Error('Database integrity check failed')
    }
  }

  #initializeSchema(db: Database): void {
    // Create memory entries table
    db.run(`
      CREATE TABLE IF NOT EXISTS memory_entries (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL CHECK(length(name) > 0),
        scope TEXT NOT NULL CHECK(scope IN ('global') OR scope LIKE 'project:%'),
        content TEXT NOT NULL CHECK(length(content) > 0),
        entry_type TEXT NOT NULL CHECK(length(entry_type) > 0),
        status TEXT CHECK(status IS NULL OR length(status) > 0),
        priority TEXT CHECK(priority IS NULL OR priority IN ('low', 'medium', 'high', 'critical')),
        tags TEXT CHECK(tags IS NULL OR length(tags) > 0),
        metadata TEXT CHECK(metadata IS NULL OR json_valid(metadata)),
        created_at INTEGER NOT NULL CHECK(created_at > 0),
        updated_at INTEGER NOT NULL CHECK(updated_at > 0),
        last_accessed INTEGER NOT NULL CHECK(last_accessed > 0),
        UNIQUE(name, scope)
      )
    `)

    // Create optimized indexes
    db.run('CREATE INDEX IF NOT EXISTS idx_memory_entries_scope_type ON memory_entries(scope, entry_type)')
    db.run('CREATE INDEX IF NOT EXISTS idx_memory_entries_updated ON memory_entries(updated_at)')
  }

  /**
   * Normalize database paths and keep home-relative paths inside home.
   */
  #resolvePath(): string {
    const path = this.configuredPath
    const resolved = resolve(resolveHomePath(path))
    if (path.startsWith('~') && !isWithinDirectory(resolved, resolveHomePath('~'))) {
      throw new Error('Memory path must not escape the home directory')
    }
    return resolved
  }

  async transaction<T>(callback: () => Promise<T>): Promise<T> {
    const current = this.#transaction
    if (current && current.owner === transactionOwner.getStore()) {
      // A nested batch shares the outer commit, even if its caller handles the error.
      if (current.failure) throw current.failure.error
      try {
        return await callback()
      } catch (error) {
        current.failure ??= { error }
        throw error
      }
    }

    // Queue independent writers on this store. The file lock also protects other stores and processes.
    const previous = this.#writerReady
    const turn = Promise.withResolvers<void>()
    this.#writerReady = turn.promise
    await previous
    try {
      const path = this.#resolvePath()
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      await using lock = new FileLock(path)
      await lock.acquire()
      // Reload the latest committed bytes only after acquiring the writer lock.
      await this.close()
      const db = await this.#getDatabase(path)
      const result = await this.#runTransaction(db, callback)
      await this.#saveDatabase(db, path)
      return result
    } finally {
      turn.resolve()
    }
  }

  async #runTransaction<T>(db: Database, callback: () => Promise<T>): Promise<T> {
    const transaction: WriteTransaction = { owner: transactionOwner.getStore() ?? Symbol('transaction') }
    db.run('BEGIN TRANSACTION')
    this.#transaction = transaction
    try {
      const result = await transactionOwner.run(transaction.owner, callback)
      if (transaction.failure) throw transaction.failure.error
      db.run('COMMIT')
      return result
    } catch (error) {
      try {
        db.run('ROLLBACK')
      } catch (rollbackError) {
        console.error('[SQLiteMemoryStore] ROLLBACK failed:', rollbackError)
      }
      throw error
    } finally {
      this.#transaction = undefined
    }
  }

  /**
   * Read memory by topic
   * Note: Does NOT update last_accessed timestamp to avoid expensive disk writes on every read.
   * The timestamp is updated when memory is modified through updateMemory operations.
   */
  async readMemory(topic: string): Promise<string | undefined> {
    const db = await this.#getDatabase()
    const scope = this.#currentScope

    const stmt = db.prepare('SELECT content FROM memory_entries WHERE name = ? AND scope = ?', [topic, scope])

    try {
      return stmt.step() ? (stmt.get()[0] as string) : undefined
    } finally {
      stmt.free()
    }
  }

  async renameMemory(oldName: string, newName: string): Promise<void> {
    await this.transaction(async () => {
      const db = await this.#getDatabase()
      const rows = db.exec('SELECT name FROM memory_entries WHERE scope = ? AND name IN (?, ?)', [this.#currentScope, oldName, newName])
      const names = rows[0]?.values.map(([name]) => name) ?? []
      if (!names.includes(oldName)) throw new MemoryRenameError(`Memory entry "${oldName}" not found.`)
      if (!newName.trim()) throw new MemoryRenameError('Name cannot be empty')
      if (names.includes(newName)) throw new MemoryRenameError(`Memory entry "${newName}" already exists.`)
      db.run('UPDATE memory_entries SET name = ? WHERE scope = ? AND name = ?', [newName, this.#currentScope, oldName])
    })
  }

  #applyMemoryUpdate(db: Database, { operation, name, content, metadata }: MemoryOperation): void {
    const scope = this.#currentScope
    if (operation === 'remove') {
      db.run('DELETE FROM memory_entries WHERE name = ? AND scope = ?', [name, scope])
      return
    }

    const stmt = db.prepare('SELECT content, entry_type, status, priority, tags FROM memory_entries WHERE name = ? AND scope = ?', [
      name,
      scope,
    ])

    const existing = stmt.step() ? stmt.getAsObject() : undefined
    stmt.free()

    if (!content) {
      throw new Error(existing ? `Content is required for ${operation} operation.` : 'Content is required for new memory entries.')
    }
    const finalContent = existing && operation === 'append' ? `${existing.content}\n${content}` : content
    // On updates, an omitted or empty field retains its stored value.
    const fields = existing
      ? {
          status: metadata?.status || existing.status,
          priority: metadata?.priority || existing.priority,
          tags: metadata?.tags || existing.tags,
        }
      : metadata
    const now = Date.now()
    db.run(
      `
      INSERT INTO memory_entries (id, name, scope, content, entry_type, status, priority, tags, metadata, created_at, updated_at, last_accessed)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(name, scope) DO UPDATE SET
        content = excluded.content,
        entry_type = excluded.entry_type,
        status = excluded.status,
        priority = excluded.priority,
        tags = excluded.tags,
        metadata = COALESCE(excluded.metadata, memory_entries.metadata),
        updated_at = excluded.updated_at,
        last_accessed = excluded.last_accessed
    `,
      [
        randomUUID(),
        name,
        scope,
        finalContent,
        metadata?.entry_type || existing?.entry_type || 'note',
        fields?.status ?? null,
        fields?.priority ?? null,
        fields?.tags ?? null,
        metadata?.metadata ?? null,
        metadata?.created_at ?? now,
        metadata?.updated_at ?? now,
        metadata?.last_accessed ?? now,
      ],
    )
  }

  /**
   * Update memory
   */
  async updateMemory(
    operation: 'append' | 'replace' | 'remove',
    topic: string,
    content: string | undefined,
    metadata?: MemoryOperation['metadata'],
  ): Promise<void> {
    return this.batchUpdateMemory([{ operation, name: topic, content, metadata }])
  }

  async selectMemory(query: MemoryQuery = {}): Promise<MemoryEntry[]> {
    const db = await this.#getDatabase()
    const { sql, params } = this.#buildQuery(query)
    const stmt = db.prepare(sql, params)
    try {
      const entries: MemoryEntry[] = []
      while (stmt.step()) entries.push(stmt.getAsObject() as MemoryEntry)
      return entries
    } finally {
      stmt.free()
    }
  }

  async countMemory(query: MemoryQuery = {}): Promise<number> {
    const db = await this.#getDatabase()
    const { sql, params } = this.#buildQuery(query)
    return Number(db.exec(`SELECT COUNT(*) FROM (${sql})`, params)[0].values[0][0])
  }

  async deleteMemory(query: MemoryQuery): Promise<number> {
    return this.transaction(async () => {
      const db = await this.#getDatabase()
      const { sql, params } = this.#buildQuery(query)
      db.run(`DELETE FROM memory_entries WHERE id IN (SELECT id FROM (${sql}))`, params)
      return db.getRowsModified()
    })
  }

  #buildQuery(query: MemoryQuery) {
    const conditions: string[] = []
    const params: Array<string | number> = []
    function where(condition: string, ...values: Array<string | number>) {
      conditions.push(condition)
      params.push(...values)
    }

    // Only an unscoped query from the global store spans all projects.
    if (query.scope !== undefined || this.#currentScope !== 'global') {
      where('scope = ?', query.scope === 'global' ? 'global' : this.#currentScope)
    }
    if (query.name) where('name = ?', nonempty(query.name, 'Name'))
    if (query.type) where('entry_type = ?', nonempty(query.type, 'Type'))
    if (query.status) where('status = ?', query.status)
    if (query.priority) {
      if (!memoryPrioritySchema.safeParse(query.priority).success) throw new Error(`Invalid priority: ${query.priority}`)
      where('priority = ?', query.priority)
    }

    if (query.tags) {
      const tags = Array.isArray(query.tags) ? query.tags : [query.tags]
      for (const tag of tags) {
        const value = nonempty(tag, 'Tags')
        const escaped = escapeLike(value)
        // Match complete tags at either end of the comma-separated list or in the middle.
        where(
          `(tags = ? OR tags LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\')`,
          value,
          `${escaped},%`,
          `%,${escaped}`,
          `%,${escaped},%`,
        )
      }
    }
    if (query.search) {
      const pattern = `%${escapeLike(query.search.trim())}%`
      where(`(content LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\')`, pattern, pattern)
    }
    if (query.createdAfter) where('created_at >= ?', query.createdAfter)
    if (query.createdBefore) where('created_at <= ?', query.createdBefore)
    if (query.updatedAfter) where('updated_at >= ?', query.updatedAfter)
    if (query.updatedBefore) where('updated_at <= ?', query.updatedBefore)

    let sql = 'SELECT * FROM memory_entries'
    if (conditions.length) sql += ` WHERE ${conditions.join(' AND ')}`
    if (query.sortBy) {
      if (!Object.hasOwn(sortColumns, query.sortBy)) {
        throw new Error(`Invalid sortBy: ${query.sortBy}`)
      }
      const order = query.sortOrder || 'desc'
      if (order !== 'asc' && order !== 'desc') {
        throw new Error(`Invalid sortOrder: ${order}`)
      }
      sql += ` ORDER BY ${sortColumns[query.sortBy]} ${order.toUpperCase()}`
    }

    // Pagination
    if (query.limit) {
      const limit = Number(query.limit)
      if (Number.isNaN(limit) || limit < 1 || limit > 10000) {
        throw new Error('Limit must be between 1 and 10000')
      }
      sql += ` LIMIT ?`
      params.push(limit)
    }

    if (query.offset) {
      const offset = Number(query.offset)
      if (Number.isNaN(offset) || offset < 0) {
        throw new Error('Offset must be >= 0')
      }
      // SQLite requires LIMIT with OFFSET. -1 leaves the result unbounded.
      if (!query.limit) sql += ' LIMIT -1'
      sql += ' OFFSET ?'
      params.push(offset)
    }

    return { sql, params }
  }

  /**
   * Batch update memory
   */
  async batchUpdateMemory(operations: MemoryOperation[]): Promise<void> {
    return this.transaction(async () => {
      const db = await this.#getDatabase()
      for (const op of operations) {
        this.#applyMemoryUpdate(db, op)
      }
    })
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close()
  }

  /** Close the in-memory snapshot. Transactions persist their own changes. */
  async close(): Promise<void> {
    const snapshot = this.#snapshot
    this.#snapshot = undefined
    if (snapshot) (await snapshot).close()
  }

  /**
   * Get database statistics
   */
  async getStats(): Promise<DatabaseStats> {
    const db = await this.#getDatabase()

    const groups = db.exec('SELECT entry_type, COUNT(*) FROM memory_entries GROUP BY entry_type')[0]?.values ?? []
    const entriesByType = Object.fromEntries(groups.map(([type, count]) => [String(type), Number(count)]))
    const totalEntries = Object.values(entriesByType).reduce((total, count) => total + count, 0)

    let databaseSize = 0
    try {
      databaseSize = (await stat(this.#resolvePath())).size
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    }
    return { totalEntries, entriesByType, databaseSize }
  }
}
