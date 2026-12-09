import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { runProgram } from '../../../src/adapters/process.ts'
import { RunError } from '../../../src/ports/types.ts'
import { tmpDir } from '../../helpers/tmp.js'

// docketship#2559: an aborted run kills the child's whole process group, so a command a shell started in the background does not outlive the run.

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000
  while (!done()) {
    if (Date.now() > deadline) throw new Error('condition not met within 5 s')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('runProgram with an abort signal', () => {
  it('kills the child and the process it started in the background when the signal aborts', async () => {
    const dir = tmpDir('process-abort-')
    const pidFile = path.join(dir, 'grandchild.pid')
    const controller = new AbortController()
    const running = runProgram('/bin/sh', ['-c', `sleep 300 & echo $! > ${pidFile}; wait`], { signal: controller.signal })
    const settled = running.then(() => null, (error: unknown) => error)
    await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '')
    const grandchild = Number(fs.readFileSync(pidFile, 'utf8').trim())
    expect(alive(grandchild)).toBe(true)
    controller.abort(new Error('limit passed'))
    const error = await settled
    expect(error).toBeInstanceOf(RunError)
    await until(() => !alive(grandchild))
  })

  it('does not start the program when the signal is already aborted', async () => {
    const dir = tmpDir('process-abort-')
    const marker = path.join(dir, 'ran')
    const controller = new AbortController()
    controller.abort()
    await expect(runProgram('/bin/sh', ['-c', `touch ${marker}`], { signal: controller.signal })).rejects.toBeInstanceOf(RunError)
    expect(fs.existsSync(marker)).toBe(false)
  })
})
