import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DatabaseStats, IMemoryStore, MemoryConfig, MemoryEntry, MemoryOperation, MemoryQuery, QueryOptions } from '@polka-codes/core'
import { DEFAULT_MEMORY_CONFIG, resolveHomePath } from '@polka-codes/core'
import initSqlJs, { type Database, type SqlJsStatic } from 'sql.js'
import { FileLock } from './file-lock.js'

// Re-export types from core for convenience
export type { MemoryEntry, MemoryOperation, MemoryQuery, QueryOptions }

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

const transactionOwner = new AsyncLocalStorage<symbol>()

type WriteTransaction = {
  owner: symbol
  failure?: { error: unknown }
}

export class SQLiteMemoryStore implements IMemoryStore {
  #snapshot?: Promise<Database>
  readonly configuredPath: string
  readonly #currentScope: string
  #transaction?: WriteTransaction
  #writerReady = Promise.resolve()

  /**
   * Reset the lock file cleanup throttle. For testing purposes only.
   */
  static resetCleanupThrottle(): void {
    FileLock.resetCleanupThrottle()
  }

  // Whitelists for validation
  private static readonly SORT_COLUMNS = {
    created: 'created_at',
    updated: 'updated_at',
    accessed: 'last_accessed',
    name: 'name',
  } as const

  private static readonly ALLOWED_SORT_ORDERS = ['asc', 'desc'] as const
  private static readonly ALLOWED_PRIORITIES = ['low', 'medium', 'high', 'critical'] as const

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
    if (path.startsWith('~')) {
      const fromHome = relative(resolveHomePath('~'), resolved)
      if (fromHome === '..' || fromHome.startsWith(`..${sep}`) || isAbsolute(fromHome)) {
        throw new Error('Memory path must not escape the home directory')
      }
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
      const lock = new FileLock(path)
      await lock.acquire()
      try {
        // Reload the latest committed bytes only after acquiring the writer lock.
        await this.close()
        const db = await this.#getDatabase(path)
        const result = await this.#runTransaction(db, callback)
        await this.#saveDatabase(db, path)
        return result
      } finally {
        await lock.release()
      }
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
    return this.transaction(async () => {
      const db = await this.#getDatabase()
      this.#applyMemoryUpdate(db, { operation, name: topic, content, metadata })
    })
  }

  /**
   * Query memory with filters
   */
  async queryMemory(query: MemoryQuery = {}, options: QueryOptions = {}): Promise<MemoryEntry[] | number> {
    // For delete operations, wrap in transaction to ensure persistence
    if (options.operation === 'delete') {
      return this.transaction(async () => {
        const db = await this.#getDatabase()
        const { sql, params } = this.buildQuery(query)
        const deleteSql = `DELETE FROM memory_entries WHERE id IN (SELECT id FROM (${sql}))`
        const stmt = db.prepare(deleteSql)
        stmt.bind(params)
        stmt.step()
        stmt.free()
        return db.getRowsModified()
      })
    }

    const db = await this.#getDatabase()
    const { sql, params } = this.buildQuery(query)

    if (options.operation === 'count') {
      const countSql = `SELECT COUNT(*) as count FROM (${sql})`
      const stmt = db.prepare(countSql)
      stmt.bind(params)
      let count = 0
      if (stmt.step()) {
        const row = stmt.getAsObject()
        count = row.count as number
      }
      stmt.free()
      return count
    }

    const stmt = db.prepare(sql)
    stmt.bind(params)

    const entries: MemoryEntry[] = []
    while (stmt.step()) {
      entries.push(stmt.getAsObject() as MemoryEntry)
    }
    stmt.free()

    return entries
  }

  /**
   * Build SQL query safely with parameterized statements
   */
  private buildQuery(query: MemoryQuery): {
    sql: string
    params: Array<string | number>
  } {
    const conditions: string[] = []
    const params: Array<string | number> = []
    let sql = 'SELECT * FROM memory_entries WHERE 1=1'

    // Scope handling
    if (query.scope !== undefined || this.#currentScope !== 'global') {
      conditions.push(`scope = ?`)
      params.push(query.scope === 'global' ? 'global' : this.#currentScope)
    }

    // Name filter (exact match)
    if (query.name) {
      if (!query.name.trim()) {
        throw new Error('Name cannot be empty')
      }
      conditions.push(`name = ?`)
      params.push(query.name.trim())
    }

    // Type filter
    if (query.type) {
      if (!query.type.trim()) {
        throw new Error('Type cannot be empty')
      }
      conditions.push(`entry_type = ?`)
      params.push(query.type.trim())
    }

    // Status filter
    if (query.status) {
      conditions.push(`status = ?`)
      params.push(query.status)
    }

    // Priority filter
    if (query.priority) {
      if (!SQLiteMemoryStore.ALLOWED_PRIORITIES.includes(query.priority as 'low' | 'medium' | 'high' | 'critical')) {
        throw new Error(`Invalid priority: ${query.priority}`)
      }
      conditions.push(`priority = ?`)
      params.push(query.priority)
    }

    // Tags filter
    if (query.tags) {
      const tags = Array.isArray(query.tags) ? query.tags : [query.tags]
      for (const tag of tags) {
        const trimmed = tag.trim()
        if (!trimmed) {
          throw new Error('Tags cannot be empty')
        }
        // Escape special LIKE characters (\, _, %) for exact matching
        const escaped = trimmed.replace(/[\\_%]/g, '\\$&')
        // Use comma-wrapped matching for precise tag filtering with ESCAPE clause
        // Matches: "tag", "tag,other", "other,tag", "other,tag,other"
        conditions.push(`(tags = ? OR tags LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\')`)
        params.push(trimmed, `${escaped},%`, `%,${escaped}`, `%,${escaped},%`)
      }
    }

    // Search filter
    if (query.search) {
      const searchTerm = query.search.trim()
      // For LIKE queries, we need to include the wildcards in the parameter value
      // Also escape special LIKE characters for literal matching
      conditions.push(`(content LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\')`)
      const searchPattern = `%${searchTerm.replace(/[\\_%]/g, '\\$&')}%`
      params.push(searchPattern, searchPattern)
    }

    // Date range filters
    if (query.createdAfter) {
      conditions.push(`created_at >= ?`)
      params.push(query.createdAfter)
    }
    if (query.createdBefore) {
      conditions.push(`created_at <= ?`)
      params.push(query.createdBefore)
    }
    if (query.updatedAfter) {
      conditions.push(`updated_at >= ?`)
      params.push(query.updatedAfter)
    }
    if (query.updatedBefore) {
      conditions.push(`updated_at <= ?`)
      params.push(query.updatedBefore)
    }

    // Build WHERE clause
    if (conditions.length > 0) {
      sql += ` AND ${conditions.join(' AND ')}`
    }

    // Sorting
    if (query.sortBy) {
      const column = SQLiteMemoryStore.SORT_COLUMNS[query.sortBy]
      if (!column) {
        throw new Error(`Invalid sortBy: ${query.sortBy}`)
      }
      const order = query.sortOrder || 'desc'
      if (!SQLiteMemoryStore.ALLOWED_SORT_ORDERS.includes(order)) {
        throw new Error(`Invalid sortOrder: ${order}`)
      }
      sql += ` ORDER BY ${column} ${order.toUpperCase()}`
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
      sql += ` OFFSET ?`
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

  /**
   * Close the in-memory snapshot. Transactions persist their own changes.
   * @param _skipSave Deprecated; accepted for compatibility and ignored.
   */
  async close(_skipSave?: boolean): Promise<void> {
    const snapshot = this.#snapshot
    this.#snapshot = undefined
    if (snapshot) (await snapshot).close()
  }

  /**
   * Get database statistics
   */
  async getStats(): Promise<DatabaseStats> {
    const db = await this.#getDatabase()

    const results = db.exec('SELECT COUNT(*) as count FROM memory_entries')
    const totalEntries = (results[0]?.values[0]?.[0] as number) || 0

    const typeResults = db.exec('SELECT entry_type, COUNT(*) as count FROM memory_entries GROUP BY entry_type')
    const entriesByType: Record<string, number> = {}
    if (typeResults.length > 0) {
      for (const row of typeResults[0].values) {
        entriesByType[row[0] as string] = row[1] as number
      }
    }

    // Get database file size
    const dbPath = this.#resolvePath()
    let databaseSize = 0
    try {
      const stats = await import('node:fs/promises').then((fs) => fs.stat(dbPath))
      databaseSize = stats.size
    } catch {
      // File might not exist yet
    }

    return {
      totalEntries,
      entriesByType,
      databaseSize,
    }
  }
}
