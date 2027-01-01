import { expect, test } from 'bun:test'

for (const { event, trigger, exitCode, stopFails } of [
  { event: 'SIGINT', trigger: "process.kill(process.pid, 'SIGINT')", exitCode: 0, stopFails: false },
  { event: 'SIGTERM', trigger: "process.kill(process.pid, 'SIGTERM')", exitCode: 1, stopFails: true },
  { event: 'uncaught exception', trigger: "throw new Error('fatal')", exitCode: 1, stopFails: false },
  { event: 'unhandled rejection', trigger: "Promise.reject(new Error('fatal'))", exitCode: 1, stopFails: false },
]) {
  test(`${event} stops the agent and releases its session before exit`, async () => {
    const moduleUrl = new URL('./interrupt.ts', import.meta.url).href
    const script = `import { InterruptHandler } from ${JSON.stringify(moduleUrl)}
      new InterruptHandler(console, {
        async stop() {
          console.log('stopping agent')
          if (${stopFails}) throw new Error('stop failed')
        },
        async cleanup() { console.log('released session') }
      })
      setTimeout(() => { ${trigger} }, 0)
      setTimeout(() => process.exit(2), 2000)`
    const child = Bun.spawn([process.execPath, '-e', script], { stdout: 'pipe', stderr: 'pipe' })
    const [code, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    expect(code).toBe(exitCode)
    expect(output.toLowerCase()).toContain(event.toLowerCase())
    expect(output).toContain('stopping agent\nreleased session')
    if (exitCode) expect(errors).toContain(stopFails ? 'stop failed' : 'fatal')
    else expect(output).toContain('Shutdown complete')
  })
}
