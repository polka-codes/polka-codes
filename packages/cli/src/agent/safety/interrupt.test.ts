import { expect, test } from 'bun:test'

for (const [signal, exitCode] of [
  ['SIGINT', 0],
  ['SIGTERM', 1],
] as const) {
  test(`${signal} releases the session even if stopping ${exitCode ? 'fails' : 'succeeds'}`, async () => {
    const moduleUrl = new URL('./interrupt.ts', import.meta.url).href
    const script = `import { InterruptHandler } from ${JSON.stringify(moduleUrl)}
 new InterruptHandler(console, {
   async stop() {
     console.log('stopping agent')
     if (${exitCode}) throw new Error('stop failed')
   },
   async cleanup() { console.log('released session') }
 })
 process.kill(process.pid, '${signal}')
 setTimeout(() => process.exit(2), 2000)`
    const child = Bun.spawn([process.execPath, '-e', script], { stdout: 'pipe', stderr: 'pipe' })
    const [code, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    expect(code).toBe(exitCode)
    expect(output).toContain(`Received ${signal}`)
    expect(output).toContain('stopping agent\nreleased session')
    if (exitCode) expect(errors).toContain('stop failed')
    else expect(output).toContain('Shutdown complete')
  })
}
