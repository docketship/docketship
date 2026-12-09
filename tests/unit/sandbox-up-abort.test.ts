// docketship#2635: an abort during `sandbox up` (done-check's journey runner kills the command's process group at its limit) left the sandbox's detached
// children running, because `up` had not yet written the state file `sandbox down` reads. `up` now stops what it started and removes its state directory
// when its `signal` aborts. Driven at the CLI main boundary (`sandboxMain`) with a stand-in `cli.js` whose child never reports ready.
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPorts, type Ports } from '../../src/ports/index.js'
import { installPorts } from '../helpers/install-ports.js'
import { sandboxMain } from '../../src/sandbox/sandbox-cli.js'
import { SANDBOX_DIR_PREFIX } from '../../src/sandbox/state.js'
import { realTmpDir } from '../helpers/tmp.js'

let work: string
let previousPorts: Ports
const children: number[] = []

beforeEach(() => {
  work = realTmpDir('sandbox-up-abort-')
  vi.stubEnv('TMPDIR', work)
  // `up` spawns real children and reads real process state, so the real ports stand in for the test ports.
  previousPorts = installPorts(createPorts())
})

afterEach(() => {
  installPorts(previousPorts)
  vi.unstubAllEnvs()
  for (const pid of children.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // already gone
    }
  }
})

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const sandboxDirs = (): string[] => readdirSync(work).filter((name) => name.startsWith(SANDBOX_DIR_PREFIX))

describe('docketship sandbox up with an aborted signal (#2635)', () => {
  it('stops the child it started and removes its state directory', async () => {
    // The stand-in child records its pid in the `--dir` it was given, then idles without ever writing `fake-t3.ready`.
    const fakeCli = join(work, 'fake-cli.js')
    writeFileSync(
      fakeCli,
      `const at = process.argv.indexOf('--dir')\nrequire('node:fs').writeFileSync(require('node:path').join(process.argv[at + 1], 'child.pid'), String(process.pid))\nsetInterval(() => {}, 1000)\n`,
    )
    const controller = new AbortController()
    const out: string[] = []
    const up = sandboxMain(['up', '--json'], { out: (l) => out.push(l), err: () => {}, cliPath: fakeCli, env: { ...process.env, TMPDIR: work }, signal: controller.signal })
    const settled = up.then(
      () => 'resolved',
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    )
    await vi.waitFor(() => expect(sandboxDirs().flatMap((d) => (existsSync(join(work, d, 'child.pid')) ? [d] : []))).toHaveLength(1), { timeout: 10_000 })
    const stateDir = join(work, sandboxDirs()[0] as string)
    const pid = Number(readFileSync(join(stateDir, 'child.pid'), 'utf8'))
    children.push(pid)
    expect(alive(pid)).toBe(true)

    controller.abort(new Error('done-check passed its limit'))

    expect(await settled).toContain('done-check passed its limit')
    await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5_000 })
    expect(existsSync(stateDir)).toBe(false)
    expect(out).toEqual([])
    // `ps` still lists no process that names the removed directory.
    expect(spawnSync('/bin/ps', ['-axo', 'command='], { encoding: 'utf8' }).stdout).not.toContain(stateDir)
  })
})
