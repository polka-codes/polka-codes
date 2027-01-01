import type { Result } from './result.js'

export function unwrap<T>(result: Result<T>): T {
  if (!result.success) throw new Error(result.error)
  return result.data
}
