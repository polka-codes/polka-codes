export type Result<T> = { success: true; data: T } | { success: false; error: string }

export function ok<T>(data: T): Result<T> {
  return { success: true, data }
}

export function err(error: string): { success: false; error: string } {
  return { success: false, error }
}
