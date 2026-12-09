import { spawn, type ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import { createT3Client } from '../../src/t3/client.js'

const HELPER = new URL('../helpers/shell-close-server.mjs', import.meta.url).pathname

const children: ChildProcess[] = []
afterEach(() => {
  for (const child of children.splice(0)) child.kill()
})

/** The fake T3 of `tests/helpers/shell-close-server.mjs`, in its own process. `closedAt` resolves with the epoch ms its socket closed. */
function startShellServer(threads: number): Promise<{ baseUrl: string; closedAt: Promise<number> }> {
  const child = spawn(process.execPath, [HELPER], { env: { ...process.env, THREADS: String(threads) } })
  children.push(child)
  child.stdout?.setEncoding('utf8')
  let lines = ''
  let onClosed: (at: number) => void = () => undefined
  const closedAt = new Promise<number>((resolve) => (onClosed = resolve))
  return new Promise((resolve, reject) => {
    let port = ''
    child.stdout?.on('data', (data: string) => {
      lines += data
      const parts = lines.split('\n')
      lines = parts.pop() ?? ''
      for (const line of parts) {
        if (port === '') {
          port = line
          resolve({ baseUrl: `http://127.0.0.1:${port}`, closedAt })
        } else if (line.startsWith('closed ')) onClosed(Number(line.slice('closed '.length)))
      }
    })
    child.once('error', reject)
    child.once('exit', (code) => port === '' && reject(new Error(`shell server exited ${code} before listening`)))
  })
}

/** Blocks this thread's event loop, as the bridge's synchronous row derive does for 4 to 6 s. */
function blockLoop(ms: number): void {
  const end = Date.now() + ms
  while (Date.now() < end) {
    /* spin */
  }
}

describe('a shell read while the bridge loop is blocked (#494)', () => {
  it('finishes reading the body while this thread cannot run', async () => {
    const { baseUrl, closedAt } = await startShellServer(4000)
    const read = createT3Client({ baseUrl, token: 't' }).shell()
    // A worker-thread read holds the body in well under 100 ms on an idle machine; 3000 ms leaves it 2500 ms on a loaded CI runner (a 1200 ms block failed at 18:07 on 2026-11-02, run 41496601088). A read that needs this loop cannot close before the block ends.
    blockLoop(3000)
    const blockedUntil = Date.now()
    const shell = await read
    // The client closes the socket once it holds the whole body. A read that needs this thread's loop closes it only after the block ends.
    expect(await closedAt).toBeLessThan(blockedUntil - 500)
    expect(shell.projects).toEqual([{ id: 'p1', workspaceRoot: '/w' }])
    expect(shell.threads).toHaveLength(4000)
    expect(shell.threads[7]).toEqual({ id: 't7', projectId: 'p1', worktreePath: '/w/7', archivedAt: null })
  }, 30_000)
})
