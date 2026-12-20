import type { IMemoryStore, MemoryQuery } from '@polka-codes/core'

export const MEMORY_PAGE_SIZE = 1000

export async function listMemoryEntries(store: IMemoryStore, query: MemoryQuery = {}) {
  const entries = await store.queryMemory({ ...query, limit: query.limit || MEMORY_PAGE_SIZE }, { operation: 'select' })
  if (!Array.isArray(entries)) throw new Error('Expected memory entries for select.')
  return entries
}
