import { resolve } from 'node:path'
import { getGlobalConfigPath, loadConfigAtPath } from '@polka-codes/cli-shared'
import { DEFAULT_MEMORY_CONFIG, type IMemoryStore, type MemoryQuery } from '@polka-codes/core'

export function getPersistentMemoryConfig(cwd?: string) {
  const config = loadConfigAtPath(getGlobalConfigPath())?.memory ?? DEFAULT_MEMORY_CONFIG
  if (!config.enabled || config.type !== 'sqlite') return undefined

  // SQLiteMemoryStore validates home-relative paths before opening the database.
  if (!cwd || !config.path || config.path.startsWith('~')) return config
  return { ...config, path: resolve(cwd, config.path) }
}

const DEFAULT_MEMORY_LIMIT = 1000

export function listMemoryEntries(store: IMemoryStore, query: MemoryQuery = {}) {
  return store.selectMemory({ ...query, limit: query.limit || DEFAULT_MEMORY_LIMIT })
}
