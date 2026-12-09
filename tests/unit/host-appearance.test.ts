import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execDefaults, readHostAppearance } from '../../src/host/host-appearance.js'
import { createPorts, type Ports } from '../../src/ports/index.js'
import { installPorts } from '../helpers/install-ports.js'
import { tmpDir } from '../helpers/tmp.js'

// #1069: the stall tests run a real `defaults` shim from PATH through the Env port, which the test ports reject.
let testPorts: Ports
beforeAll(() => {
  testPorts = installPorts(createPorts())
})
afterAll(() => {
  installPorts(testPorts)
})

function exitError(code: number, stderr = ''): Error & { code: number; stderr: string } {
  return Object.assign(new Error(`exit ${code}`), { code, stderr })
}

const NO_KEY = 'The domain/default pair of (kCFPreferencesAnyApplication, AppleInterfaceStyle) does not exist\n'

describe('readHostAppearance', () => {
  it('reads Dark from the global AppleInterfaceStyle default', async () => {
    const calls: string[][] = []
    const run = async (cmd: string, args: string[]) => (calls.push([cmd, ...args]), 'Dark\n')
    expect(await readHostAppearance({ platform: 'darwin', run })).toBe('dark')
    expect(calls).toEqual([['defaults', 'read', '-g', 'AppleInterfaceStyle']])
  })

  it('reads light when macOS has no AppleInterfaceStyle key (defaults exits 1)', async () => {
    const run = async () => Promise.reject(exitError(1, NO_KEY))
    expect(await readHostAppearance({ platform: 'darwin', run })).toBe('light')
  })

  it('answers null when defaults fails another way or the host is not macOS', async () => {
    expect(await readHostAppearance({ platform: 'darwin', run: async () => Promise.reject(new Error('spawn ENOENT')) })).toBeNull()
    expect(await readHostAppearance({ platform: 'linux', run: async () => 'Dark' })).toBeNull()
  })

  it('answers null, not light, for an exit 1 whose stderr does not say the key is missing', async () => {
    const log: string[] = []
    const run = async () => Promise.reject(exitError(1, 'Unable to read preferences\n'))
    expect(await readHostAppearance({ platform: 'darwin', run, log: (line) => log.push(line) })).toBeNull()
    expect(await readHostAppearance({ platform: 'darwin', run: async () => Promise.reject(exitError(1)) })).toBeNull()
  })

  it('answers null for an empty stdout and for a timeout', async () => {
    expect(await readHostAppearance({ platform: 'darwin', run: async () => '' })).toBeNull()
    const timeout = Object.assign(new Error('timed out'), { code: null, signal: 'SIGTERM', killed: true, stderr: '' })
    expect(await readHostAppearance({ platform: 'darwin', run: async () => Promise.reject(timeout) })).toBeNull()
  })

  it('logs one line with the exit code, signal and first 200 characters of stderr for every null read', async () => {
    const log: string[] = []
    const stderr = 'x'.repeat(300)
    const failure = Object.assign(new Error('boom'), { code: 1, signal: null, stderr })
    await readHostAppearance({ platform: 'darwin', run: async () => Promise.reject(failure), log: (line) => log.push(line) })
    expect(log).toHaveLength(1)
    expect(log[0]).toContain('code=1')
    expect(log[0]).toContain('signal=null')
    expect(log[0]).toContain('x'.repeat(200))
    expect(log[0]).not.toContain('x'.repeat(201))
    expect(log[0]).not.toContain('\n')

    await readHostAppearance({ platform: 'darwin', run: async () => '', log: (line) => log.push(line) })
    expect(log).toHaveLength(2)
  })

  it('logs nothing for a good read or a read off macOS', async () => {
    const log: string[] = []
    await readHostAppearance({ platform: 'darwin', run: async () => 'Dark\n', log: (line) => log.push(line) })
    await readHostAppearance({ platform: 'darwin', run: async () => Promise.reject(exitError(1, NO_KEY)), log: (line) => log.push(line) })
    await readHostAppearance({ platform: 'linux', run: async () => 'Dark', log: (line) => log.push(line) })
    expect(log).toEqual([])
  })
})

describe('readHostAppearance under an event-loop stall (#569)', () => {
  async function withDefaultsShim<T>(script: string, body: () => Promise<T>): Promise<T> {
    const dir = tmpDir('defaults-shim-')
    writeFileSync(join(dir, 'defaults'), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
    const path = process.env.PATH
    process.env.PATH = `${dir}:${path}`
    try {
      return await body()
    } finally {
      process.env.PATH = path
    }
  }

  it('reads Dark when the loop stays blocked past the 2000 ms exec timeout while defaults runs', async () => {
    const log: string[] = []
    const result = await withDefaultsShim('echo Dark', async () => {
      const read = readHostAppearance({ platform: 'darwin', run: execDefaults, log: (line) => log.push(line) })
      const end = Date.now() + 2300
      while (Date.now() < end) {
        /* the bridge's derive blocks the loop like this */
      }
      return read
    })
    expect({ result, log }).toEqual({ result: 'dark', log: [] })
  })

  // #5448: this case once ran a real `exit 0` shim under the 2000 ms exec timeout, and a loaded merge batch
  // killed the shim, so the log held a SIGTERM line instead of `unexpected stdout`. A fake runner has no child.
  it('answers null, after three reads, and logs one line when defaults keeps answering with empty stdout', async () => {
    const log: string[] = []
    let reads = 0
    const run = async () => (reads++, '')
    const result = await readHostAppearance({ platform: 'darwin', run, log: (line) => log.push(line) })
    expect(result).toBeNull()
    expect(reads).toBe(3)
    expect(log).toHaveLength(1)
    expect(log[0]).toContain('unexpected stdout')
  })
})
