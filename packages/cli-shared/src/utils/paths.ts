import { isAbsolute, relative, sep } from 'node:path'

/** Includes the directory itself. Resolve symlinks first when checking physical containment. */
export function isWithinDirectory(candidate: string, directory: string): boolean {
  const path = relative(directory, candidate)
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path)
}
