import { dirname, resolve } from 'node:path'

export function quoteShellArg(arg: string): string {
  if (process.platform === 'win32') {
    // Double backslashes before quotes and at the end of a quoted Windows argument.
    const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')
    return `"${escaped}"`
  }
  return `'${arg.replace(/'/g, "'\\''")}'`
}

export function polkaRunCommand(name: string, configPaths: string[] = []): string {
  // Source runs under Bun. Both published entry points live beside bin.cjs.
  const bin = resolve(dirname(import.meta.filename), import.meta.filename.endsWith('.ts') ? '../bin.ts' : 'bin.cjs')
  const flags = configPaths.map((path) => `--config ${quoteShellArg(path)}`)
  return [quoteShellArg(process.execPath), quoteShellArg(bin), ...flags, 'run', name].join(' ')
}
