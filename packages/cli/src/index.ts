export * from './api'
export * from './config-validation'
export * from './errors'
export * from './mcp/errors'

if (import.meta.main) {
  const { main } = await import('./program.js')
  main()
}
