import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkoutEnv } from '../../src/done-check/done-check.js'
import { tmpDir } from '../helpers/tmp.js'

// #4175: a `cmd:` item that starts with `docketship` ran on a machine whose PATH lacks the installed binary and posted
// `command not found: docketship`. The checkout's env now carries a `docketship` shim. The shell is real; nothing reaches gh or the network.

let dir: string
let checkout: string
let home: string
let nodeDir: string
const saved = { PATH: process.env.PATH, HOME: process.env.HOME }

beforeEach(() => {
  dir = tmpDir('done-check-docketship-path-')
  checkout = path.join(dir, 'checkout')
  home = path.join(dir, 'home')
  nodeDir = path.join(dir, 'node-bin')
  fs.mkdirSync(checkout)
  fs.mkdirSync(home)
  fs.mkdirSync(nodeDir)
  fs.symlinkSync(process.execPath, path.join(nodeDir, 'node'))
  process.env.PATH = `${nodeDir}:/usr/bin:/bin`
  process.env.HOME = home
})

afterEach(() => {
  process.env.PATH = saved.PATH
  process.env.HOME = saved.HOME
})

function writeCli(): void {
  fs.mkdirSync(path.join(checkout, 'dist'))
  fs.writeFileSync(path.join(checkout, 'dist', 'cli.js'), `console.log('checkout-cli ' + process.argv.slice(2).join(' '))\n`)
}

function writeInstalled(where: string): void {
  fs.mkdirSync(where, { recursive: true })
  fs.writeFileSync(path.join(where, 'docketship'), `#!/bin/sh\necho "installed $*"\n`, { mode: 0o755 })
}

/** Runs a command the way done-check does: `/bin/sh -c` in the checkout with the env `checkoutEnv` built. */
function runItem(command: string): { code: number | null; output: string } {
  const { env, cleanup } = checkoutEnv(checkout, { nodeBinDir: () => null, pathExists: fs.existsSync })
  try {
    const done = spawnSync('/bin/sh', ['-c', command], { cwd: checkout, env, encoding: 'utf8' })
    return { code: done.status, output: `${done.stdout}${done.stderr}` }
  } finally {
    cleanup()
  }
}

describe('done-check: a docketship cmd item on a machine without docketship on PATH (#4175)', () => {
  it('runs the checkout\'s dist/cli.js', () => {
    writeCli()
    const done = runItem('docketship scorecard backfill --dry-run')
    expect(done.output).not.toContain('command not found')
    expect(done.output).toContain('checkout-cli scorecard backfill --dry-run')
    expect(done.code).toBe(0)
  })

  it('finds a dist/cli.js that an earlier item of the same run built after the env was made', () => {
    const { env, cleanup } = checkoutEnv(checkout, { nodeBinDir: () => null, pathExists: fs.existsSync })
    try {
      writeCli()
      const done = spawnSync('/bin/sh', ['-c', 'docketship story related'], { cwd: checkout, env, encoding: 'utf8' })
      expect(done.stdout).toContain('checkout-cli story related')
    } finally {
      cleanup()
    }
  })

  it('falls back to the binary in ~/.local/bin when the checkout has no build', () => {
    writeInstalled(path.join(home, '.local', 'bin'))
    const done = runItem('docketship scorecard backfill')
    expect(done.output).toContain('installed scorecard backfill')
    expect(done.code).toBe(0)
  })

  it('prefers a docketship already on PATH over the shim', () => {
    writeCli()
    const onPath = path.join(dir, 'on-path')
    writeInstalled(onPath)
    process.env.PATH = `${onPath}:${process.env.PATH}`
    expect(runItem('docketship scorecard backfill').output).toContain('installed scorecard backfill')
  })

  it('fails with a message that names the missing build, never `command not found`, when no docketship exists', () => {
    const done = runItem('docketship scorecard backfill')
    expect(done.code).toBe(1)
    expect(done.output).toContain('docketship is not installed on this machine and the checkout has no dist/cli.js')
    expect(done.output).not.toContain('command not found')
  })

  it('removes the shim directory on cleanup', () => {
    const { env, cleanup } = checkoutEnv(checkout, { nodeBinDir: () => null, pathExists: fs.existsSync })
    const shimDir = (env.PATH ?? '').split(path.delimiter).find((entry) => fs.existsSync(path.join(entry, 'docketship')))
    expect(shimDir).toBeDefined()
    cleanup()
    expect(fs.existsSync(shimDir as string)).toBe(false)
  })
})
