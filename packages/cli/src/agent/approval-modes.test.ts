import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const fixture = fileURLToPath(new URL('./test-fixtures/approval-modes.ts', import.meta.url))
for (const mode of ['goal', 'continuous']) {
  for (const decision of ['accept', 'reject', 'closed', 'noninteractive', 'none', 'interrupt']) {
    test(`${mode} mode records the task outcome for ${decision}`, async () => {
      const dir = await mkdtemp(join(tmpdir(), 'approval-modes-'))
      try {
        await writeFile(
          join(dir, 'package.json'),
          JSON.stringify({ scripts: { typecheck: 'true', build: 'true', lint: 'echo source.ts >&2; exit 1', fix: 'true' } }),
        )
        await writeFile(join(dir, 'check.test.ts'), "import { test } from 'bun:test'; test('passes', () => {});")
        execFileSync('git', ['init', '-q'], { cwd: dir })
        execFileSync('git', ['add', 'package.json'], { cwd: dir })
        execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial'], { cwd: dir })
        const child = Bun.spawn([process.execPath, fixture, mode, decision], {
          cwd: dir,
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'pipe',
        })
        let output = ''
        let answeredPlan = false
        let answeredTask = false
        function answer(value: string) {
          if (decision === 'closed') return child.stdin.end()
          child.stdin.write(`${value}\n`)
          child.stdin.flush()
        }
        const read = (async () => {
          for await (const chunk of child.stdout) {
            output += new TextDecoder().decode(chunk)
            if (!answeredPlan && output.includes('proceed with this plan?')) {
              expect(output).not.toContain('TASK_WORKFLOW_STARTED')
              answeredPlan = true
              answer(' Y ')
            }
            if (!answeredTask && output.includes('Approve this task?')) {
              expect(output).not.toContain('TASK_WORKFLOW_STARTED')
              answeredTask = true
              answer(decision === 'accept' ? 'yes' : 'no')
            }
          }
        })()
        const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text(), read])
        expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
        const state = await Bun.file(join(dir, '.polka/state/agent-state.json')).json()
        if (decision === 'interrupt') {
          expect(output).toContain('Shutdown complete')
          expect(output).not.toContain('failed:')
          expect(output).not.toContain('Execution failed')
          expect(output).not.toContain('Plan execution complete')
          expect(output).not.toContain('Execution complete')
          expect(state).toMatchObject({
            currentMode: 'stopped',
            taskQueue: [],
            cancelledTasks: [{ status: 'cancelled' }],
            metrics: { totalTasks: 1, tasksFailed: 0, tasksCompleted: 0 },
          })
          return
        }
        const line = output.split('\n').find((line) => line.startsWith('RESULT:'))
        if (!line) throw new Error(output || 'No child output')
        const executed = decision === 'none' || decision === 'accept'
        expect(JSON.parse(line.slice(7))).toEqual({
          taskCalls: executed ? (mode === 'continuous' ? 2 : 1) : 0,
          queued: 0,
          completed: executed ? ['completed'] : [],
          blocked: !executed && (mode === 'continuous' || decision === 'reject') ? ['blocked'] : [],
        })
        expect(state.metrics).toMatchObject({ totalTasks: Number(executed), tasksCompleted: Number(executed), tasksFailed: 0 })
        expect(answeredTask).toBe(decision === 'accept' || decision === 'reject' || (mode === 'continuous' && decision === 'closed'))
        expect(answeredPlan).toBe(mode === 'goal' && !['none', 'noninteractive'].includes(decision))
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    }, 15000)
  }
}
