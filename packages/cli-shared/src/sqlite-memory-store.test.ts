import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MemoryConfig } from '@polka-codes/core'
import { SQLiteMemoryStore } from './sqlite-memory-store'

describe('SQLiteMemoryStore', () => {
  let directory: string
  let store: SQLiteMemoryStore
  let config: MemoryConfig

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'polka-memory-'))
    config = { enabled: true, type: 'sqlite', path: join(directory, 'test.sqlite') }
    store = new SQLiteMemoryStore(config, 'project:/tmp/test-project')
  })

  afterEach(async () => {
    try {
      await store.close()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  describe('CRUD Operations', () => {
    it('should create and read memory entry', async () => {
      await store.updateMemory('replace', 'test-entry', 'Test content', {
        entry_type: 'note',
      })

      const content = await store.readMemory('test-entry')
      expect(content).toBe('Test content')
    })

    it('should update existing entry', async () => {
      await store.updateMemory('replace', 'test-entry', 'Original content', {
        entry_type: 'note',
      })

      await store.updateMemory('replace', 'test-entry', 'Updated content', {
        entry_type: 'note',
      })

      const content = await store.readMemory('test-entry')
      expect(content).toBe('Updated content')
    })

    it('should append to existing entry', async () => {
      await store.updateMemory('replace', 'test-entry', 'Line 1', {
        entry_type: 'note',
      })

      await store.updateMemory('append', 'test-entry', 'Line 2', {
        entry_type: 'note',
      })

      const content = await store.readMemory('test-entry')
      expect(content).toBe('Line 1\nLine 2')
    })

    it('should delete memory entry', async () => {
      await store.updateMemory('replace', 'test-entry', 'Test content', {
        entry_type: 'note',
      })

      await store.updateMemory('remove', 'test-entry', undefined)

      const content = await store.readMemory('test-entry')
      expect(content).toBeUndefined()
    })

    it('should return undefined for non-existent entry', async () => {
      const content = await store.readMemory('non-existent')
      expect(content).toBeUndefined()
    })

    it('should preserve metadata across updates', async () => {
      await store.updateMemory('replace', 'test-entry', 'Content', {
        entry_type: 'todo',
        status: 'open',
        priority: 'high',
        tags: 'bug,urgent',
      })

      await store.updateMemory('append', 'test-entry', ' - more info')

      const content = await store.readMemory('test-entry')
      expect(content).toBe('Content\n - more info')

      const entries = await store.selectMemory({ search: 'test-entry' })
      expect(entries).toHaveLength(1)
      expect(entries[0].entry_type).toBe('todo')
      expect(entries[0].status).toBe('open')
      expect(entries[0].priority).toBe('high')
      expect(entries[0].tags).toBe('bug,urgent')
    })
  })

  describe('Query Functionality', () => {
    beforeEach(async () => {
      await store.batchUpdateMemory([
        {
          operation: 'replace',
          name: 'todo-1',
          content: 'Fix login bug',
          metadata: { entry_type: 'todo', status: 'open', priority: 'high', tags: 'bug,auth', updated_at: 1 },
        },
        {
          operation: 'replace',
          name: 'todo-2',
          content: 'Add tests',
          metadata: { entry_type: 'todo', status: 'open', priority: 'medium', tags: 'testing', updated_at: 2 },
        },
        {
          operation: 'replace',
          name: 'todo-3',
          content: 'Refactor code',
          metadata: { entry_type: 'todo', status: 'done', priority: 'low', tags: 'cleanup', updated_at: 3 },
        },
        {
          operation: 'replace',
          name: 'bug-1',
          content: 'Security issue',
          metadata: { entry_type: 'bug', status: 'open', priority: 'critical', tags: 'security', updated_at: 4 },
        },
        {
          operation: 'replace',
          name: 'note-1',
          content: 'Meeting notes',
          metadata: { entry_type: 'note', tags: 'documentation', updated_at: 5 },
        },
      ])
    })

    it('should query all entries', async () => {
      const entries = await store.selectMemory()
      expect(entries).toHaveLength(5)
    })

    it('should filter by type', async () => {
      const todos = await store.selectMemory({ type: 'todo' })
      expect(todos).toHaveLength(3)

      const bugs = await store.selectMemory({ type: 'bug' })
      expect(bugs).toHaveLength(1)
    })

    it('should filter by status', async () => {
      const open = await store.selectMemory({ status: 'open' })
      expect(open).toHaveLength(3)

      const done = await store.selectMemory({ status: 'done' })
      expect(done).toHaveLength(1)
    })

    it('applies an offset without requiring a page size to select, count or delete', async () => {
      const query = { sortBy: 'updated', sortOrder: 'asc', offset: 3 } as const
      const last = await store.selectMemory(query)
      expect(last.map((entry) => entry.updated_at)).toEqual([4, 5])
      expect(await store.countMemory(query)).toBe(2)
      expect(await store.deleteMemory(query)).toBe(2)
      expect((await store.selectMemory({ sortBy: 'updated', sortOrder: 'asc' })).map((entry) => entry.updated_at)).toEqual([1, 2, 3])
    })

    it('should filter by priority', async () => {
      const high = await store.selectMemory({ priority: 'high' })
      expect(high).toHaveLength(1)

      const critical = await store.selectMemory({ priority: 'critical' })
      expect(critical).toHaveLength(1)
    })

    it('should filter by tags', async () => {
      const bugs = await store.selectMemory({ tags: 'bug' })
      expect(bugs).toHaveLength(1)
    })

    it('should search in content and name', async () => {
      const results = await store.selectMemory({ search: 'login' })
      expect(results).toHaveLength(1)
      expect(results[0].name).toBe('todo-1')
    })

    it('should combine multiple filters', async () => {
      const results = await store.selectMemory({ type: 'todo', status: 'open' })
      expect(results).toHaveLength(2)
    })

    it('selects, counts and deletes the same sorted page of matching entries', async () => {
      const query = { type: 'todo', sortBy: 'updated', sortOrder: 'desc', limit: 1, offset: 1 } as const
      expect(await store.countMemory({ type: 'todo' })).toBe(3)
      expect((await store.selectMemory(query)).map((entry) => entry.name)).toEqual(['todo-2'])
      expect(await store.countMemory(query)).toBe(1)
      expect(await store.deleteMemory(query)).toBe(1)
      await store.close()
      const remaining = await store.selectMemory({ sortBy: 'updated' })
      expect(remaining.map((entry) => entry.name)).toEqual(['note-1', 'bug-1', 'todo-3', 'todo-1'])
    })
  })

  describe('Security and Validation', () => {
    it('should reject empty type', async () => {
      await expect(store.selectMemory({ type: '  ' })).rejects.toThrow('Type cannot be empty')
    })

    it('should reject invalid priority', async () => {
      await expect(store.selectMemory({ priority: 'invalid' })).rejects.toThrow('Invalid priority')
    })

    it('should reject invalid tags', async () => {
      await expect(store.selectMemory({ tags: '   ' })).rejects.toThrow('Tags cannot be empty')
    })

    it('should reject invalid limit', async () => {
      await expect(store.selectMemory({ limit: -1 })).rejects.toThrow('Limit must be between 1 and 10000')

      await expect(store.selectMemory({ limit: 10001 })).rejects.toThrow('Limit must be between 1 and 10000')
    })

    it('should reject invalid offset', async () => {
      await expect(store.selectMemory({ offset: -1 })).rejects.toThrow('Offset must be >= 0')
    })

    it('should reject invalid sortBy', async () => {
      // @ts-expect-error JavaScript callers can supply unsupported sorting options.
      await expect(store.selectMemory({ sortBy: 'invalid' })).rejects.toThrow('Invalid sortBy')
    })

    it('should reject invalid sortOrder', async () => {
      // @ts-expect-error JavaScript callers can supply unsupported sorting options.
      await expect(store.selectMemory({ sortBy: 'created', sortOrder: 'invalid' })).rejects.toThrow('Invalid sortOrder')
    })

    it('matches LIKE wildcards literally in names and content', async () => {
      await store.updateMemory('replace', 'plain', 'Test content')
      await store.updateMemory('replace', 'literal', 'Text with %_ characters')
      await store.updateMemory('replace', 'name%_', 'Text')
      const results = await store.selectMemory({ search: '%_', sortBy: 'name', sortOrder: 'asc' })
      expect(results.map((entry) => entry.name)).toEqual(['literal', 'name%_'])
    })
  })

  describe('Edge Cases', () => {
    it('should handle special characters in content', async () => {
      const specialContent = `
        <script>alert("xss")</script>
        SQL: ' OR "1"="1
        Quotes: "double" and 'single'
        Newlines: \n\n
        Tabs: \t\t
      `

      await store.updateMemory('replace', 'special-chars', specialContent, {
        entry_type: 'note',
      })

      const content = await store.readMemory('special-chars')
      expect(content).toBe(specialContent)
    })

    it('should handle very long content', async () => {
      const longContent = 'x'.repeat(100000) // 100KB

      await store.updateMemory('replace', 'long-content', longContent, {
        entry_type: 'note',
      })

      const content = await store.readMemory('long-content')
      expect(content).toHaveLength(100000)
    })

    it('should handle unicode content', async () => {
      const unicodeContent = 'Hello 世界 🌍 🎉 emoji test'

      await store.updateMemory('replace', 'unicode', unicodeContent, {
        entry_type: 'note',
      })

      const content = await store.readMemory('unicode')
      expect(content).toBe(unicodeContent)
    })

    it('should handle concurrent operations', async () => {
      const operations = Array.from({ length: 10 }, (_, i) =>
        store.updateMemory('replace', `concurrent-${i}`, `Content ${i}`, {
          entry_type: 'note',
        }),
      )

      await Promise.all(operations)

      const entries = await store.selectMemory()
      expect(entries).toHaveLength(10)
    })

    it('should handle empty content error', async () => {
      await expect(store.updateMemory('replace', 'test', '', { entry_type: 'note' })).rejects.toThrow()
    })

    it('should handle default topic name', async () => {
      await store.updateMemory('replace', ':default:', 'Default content', {
        entry_type: 'note',
      })

      const content = await store.readMemory(':default:')
      expect(content).toBe('Default content')
    })
  })

  describe('Database Statistics', () => {
    it('should return correct statistics', async () => {
      await store.updateMemory('replace', 'todo-1', 'Content', { entry_type: 'todo' })
      await store.updateMemory('replace', 'todo-2', 'Content', { entry_type: 'todo' })
      await store.updateMemory('replace', 'bug-1', 'Content', { entry_type: 'bug' })

      const stats = await store.getStats()

      expect(stats.totalEntries).toBe(3)
      expect(stats.entriesByType.todo).toBe(2)
      expect(stats.entriesByType.bug).toBe(1)
      expect(stats.databaseSize).toBeGreaterThan(0)
    })

    it('counts every stored type, including names inherited by plain objects', async () => {
      await store.updateMemory('replace', 'special', 'Text', { entry_type: '__proto__' })
      const stats = await store.getStats()
      expect(Object.entries(stats.entriesByType)).toEqual([['__proto__', 1]])
      expect(stats.totalEntries).toBe(1)
    })

    it('should return zero statistics for empty database', async () => {
      const stats = await store.getStats()

      expect(stats.totalEntries).toBe(0)
      expect(stats.entriesByType).toEqual({})
    })
  })

  it('rolls back nested updates while preserving already committed data', async () => {
    await store.updateMemory('replace', 'kept', 'original')
    await expect(
      store.transaction(async () => {
        await store.updateMemory('replace', 'kept', 'changed')
        await store.updateMemory('replace', 'added', 'new')
        throw new Error('Abort transaction')
      }),
    ).rejects.toThrow('Abort transaction')

    expect(await store.readMemory('kept')).toBe('original')
    expect(await store.readMemory('added')).toBeUndefined()
    await store.close()
    expect(await store.readMemory('kept')).toBe('original')
    expect(await store.readMemory('added')).toBeUndefined()
  })

  describe('Scope Management', () => {
    for (const currentScope of ['global', 'project:/tmp/project-2']) {
      for (const scope of [undefined, 'auto', 'project', 'global'] as const) {
        it(`scopes select/count/delete for ${currentScope} with ${scope ?? 'omitted'} scope`, async () => {
          const scopes = ['global', 'project:/tmp/project-1', 'project:/tmp/project-2']
          for (const writerScope of scopes) {
            const writer = new SQLiteMemoryStore(config, writerScope)
            try {
              await writer.updateMemory('replace', 'shared-name', writerScope)
            } finally {
              await writer.close()
            }
          }
          const expectedScopes = scope === undefined && currentScope === 'global' ? scopes : [scope === 'global' ? 'global' : currentScope]
          const reader = new SQLiteMemoryStore(config, currentScope)
          try {
            const entries = await reader.selectMemory({ scope })
            expect(entries.map((entry) => entry.scope).sort()).toEqual([...expectedScopes].sort())
            expect(await reader.countMemory({ scope })).toBe(expectedScopes.length)
            expect(await reader.deleteMemory({ scope })).toBe(expectedScopes.length)
          } finally {
            await reader.close()
          }
          const reopened = new SQLiteMemoryStore(config, 'global')
          try {
            const entries = await reopened.selectMemory()
            expect(entries.map((entry) => entry.scope).sort()).toEqual(scopes.filter((item) => !expectedScopes.includes(item)).sort())
          } finally {
            await reopened.close()
          }
        })
      }
    }

    it('should isolate entries by scope', async () => {
      const store1 = new SQLiteMemoryStore(config, 'project:/tmp/project-1')
      const store2 = new SQLiteMemoryStore(config, 'project:/tmp/project-2')

      try {
        await store1.updateMemory('replace', 'same-name', 'Project 1 content', {
          entry_type: 'note',
        })
        await store2.updateMemory('replace', 'same-name', 'Project 2 content', {
          entry_type: 'note',
        })

        const content1 = await store1.readMemory('same-name')
        const content2 = await store2.readMemory('same-name')

        expect(content1).toBe('Project 1 content')
        expect(content2).toBe('Project 2 content')
      } finally {
        await store1.close()
        await store2.close()
      }
    })
  })

  it('reopens a fresh database after a writer recovers corruption', async () => {
    await store.updateMemory('replace', 'before', 'original')
    await writeFile(store.configuredPath, 'corrupted data')
    await store.updateMemory('replace', 'after', 'new')
    await store.close()
    expect(await store.readMemory('before')).toBeUndefined()
    expect(await store.readMemory('after')).toBe('new')
  })

  describe('Tag Filtering Improvements', () => {
    beforeEach(async () => {
      // Create test entries with various tag formats
      await store.updateMemory('replace', 'entry1', 'Content 1', {
        entry_type: 'note',
        tags: 'fix-bug',
      })
      await store.updateMemory('replace', 'entry2', 'Content 2', {
        entry_type: 'note',
        tags: 'fix-bug,high-priority',
      })
      await store.updateMemory('replace', 'entry3', 'Content 3', {
        entry_type: 'note',
        tags: 'high-priority',
      })
      await store.updateMemory('replace', 'entry4', 'Content 4', {
        entry_type: 'note',
        tags: 'feature',
      })
    })

    it('should filter by exact tag match', async () => {
      const results = await store.selectMemory({ tags: 'fix-bug' })
      expect(results).toHaveLength(2)
      expect(results.map((r) => r.name)).toContain('entry1')
      expect(results.map((r) => r.name)).toContain('entry2')
    })

    it('should filter by tag at beginning of comma list', async () => {
      const results = await store.selectMemory({ tags: 'high-priority' })
      expect(results).toHaveLength(2)
      expect(results.map((r) => r.name)).toContain('entry2')
      expect(results.map((r) => r.name)).toContain('entry3')
    })

    it('should not match partial tags', async () => {
      // Should not match "fix-bug" when searching for "bug"
      const results = await store.selectMemory({ tags: 'bug' })
      expect(results).toHaveLength(0)
    })

    it('should handle tags with spaces', async () => {
      await store.updateMemory('replace', 'entry5', 'Content 5', {
        entry_type: 'note',
        tags: 'fix bug',
      })

      const results = await store.selectMemory({ tags: 'fix bug' })
      expect(results).toHaveLength(1)
      expect(results[0].name).toBe('entry5')
    })
  })

  describe('Batch Update Memory', () => {
    it('should perform multiple operations atomically in a single transaction', async () => {
      // Create initial entries
      await store.updateMemory('replace', 'entry1', 'Content 1', {
        entry_type: 'note',
        tags: 'tag1',
      })
      await store.updateMemory('replace', 'entry2', 'Content 2', {
        entry_type: 'note',
        tags: 'tag2',
      })

      // Perform batch update
      await store.batchUpdateMemory([
        {
          operation: 'replace',
          name: 'entry1',
          content: 'Updated Content 1',
          metadata: { entry_type: 'note', tags: 'updated-tag1' },
        },
        {
          operation: 'replace',
          name: 'entry2',
          content: 'Updated Content 2',
          metadata: { entry_type: 'note', tags: 'updated-tag2' },
        },
        {
          operation: 'replace',
          name: 'entry3',
          content: 'New Content 3',
          metadata: { entry_type: 'note', tags: 'tag3' },
        },
      ])

      // Verify all updates were applied
      const entry1 = await store.selectMemory({ search: 'entry1' })
      const entry2 = await store.selectMemory({ search: 'entry2' })
      const entry3 = await store.selectMemory({ search: 'entry3' })

      expect(entry1).toHaveLength(1)
      expect(entry1[0].content).toBe('Updated Content 1')
      expect(entry1[0].tags).toBe('updated-tag1')

      expect(entry2).toHaveLength(1)
      expect(entry2[0].content).toBe('Updated Content 2')
      expect(entry2[0].tags).toBe('updated-tag2')

      expect(entry3).toHaveLength(1)
      expect(entry3[0].content).toBe('New Content 3')
      expect(entry3[0].tags).toBe('tag3')
    })

    it('should support atomic rename using batch operations', async () => {
      // Create entry with metadata
      await store.updateMemory('replace', 'old-name', 'Content', {
        entry_type: 'note',
        status: 'active',
        priority: 'high',
        tags: 'important',
      })

      // Perform atomic rename using batch operations
      await store.batchUpdateMemory([
        {
          operation: 'replace',
          name: 'new-name',
          content: 'Content',
          metadata: { entry_type: 'note', status: 'active', priority: 'high', tags: 'important' },
        },
        { operation: 'remove', name: 'old-name' },
      ])

      // Verify rename worked and metadata was preserved
      const oldEntry = await store.selectMemory({ search: 'old-name' })
      const newEntry = await store.selectMemory({ search: 'new-name' })

      expect(oldEntry).toHaveLength(0)
      expect(newEntry).toHaveLength(1)
      expect(newEntry[0].content).toBe('Content')
      expect(newEntry[0].entry_type).toBe('note')
      expect(newEntry[0].status).toBe('active')
      expect(newEntry[0].priority).toBe('high')
      expect(newEntry[0].tags).toBe('important')
    })
  })

  it('cleans up only expired legacy locks belonging to the database on release', async () => {
    const now = Date.now()
    const old = now - 700_000
    const recent = now - 300_000
    const kept = [
      `test.sqlite.lock.released.${recent}`,
      `test.sqlite.lock.stale.${recent}`,
      `test.sqlite.bak.lock.invalid.${old}`,
      `test.sqlite.lock.backup.lock.stale.${old}`,
      'test.sqlite.lock.corrupt.invalid',
      'test.sqlite.lock.retired-123-456',
    ]
    for (const name of kept) await writeFile(join(directory, name), 'keep')
    for (const kind of ['released', 'stale', 'invalid', 'corrupt']) {
      await writeFile(`${store.configuredPath}.lock.${kind}.${old}`, 'expired')
    }

    // A fresh writer runs cleanup regardless of the per-process throttle.
    const fixture = join(import.meta.dirname, 'test-fixtures/memory-path.ts')
    const writer = Bun.spawn([process.execPath, fixture, store.configuredPath], { stderr: 'pipe' })
    expect({ code: await writer.exited, stderr: await new Response(writer.stderr).text() }).toEqual({ code: 0, stderr: '' })
    expect((await readdir(directory)).sort()).toEqual(['test.sqlite', ...kept].sort())
  })
})
