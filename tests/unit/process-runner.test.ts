import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { runProgram } from '../../src/adapters/process.ts'
import { RunError } from '../../src/ports/types.ts'
import { tmpDir } from '../helpers/tmp.js'

// docketship#363: an aborted run gets a SIGTERM grace long enough for a test script's EXIT trap to stop its docker containers (`docker stop` waits 10 s) before SIGKILL.

async function until(done: () => boolean, limitMs: number): Promise<void> {
  const deadline = Date.now() + limitMs
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`condition not met within ${limitMs} ms`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('runProgram abort grace', () => {
  it('lets a child that traps SIGTERM finish a 6 s cleanup and write its marker before the run settles', async () => {
    const dir = tmpDir('process-runner-')
    const ready = path.join(dir, 'ready')
    const marker = path.join(dir, 'cleaned')
    const script = `trap 'sleep 6; echo cleaned > ${marker}; exit 0' TERM; echo up > ${ready}; while :; do sleep 0.1; done`
    const controller = new AbortController()
    const running = runProgram('/bin/sh', ['-c', script], { signal: controller.signal })
    const settled = running.then(() => null, (error: unknown) => error)
    await until(() => fs.existsSync(ready), 5000)

    controller.abort(new Error('limit passed'))
    const error = await settled

    expect(error).toBeInstanceOf(RunError)
    expect(fs.existsSync(marker)).toBe(true)
  }, 30_000)
})
