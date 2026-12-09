import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { bridgeLogPaths, rotateLog, startLogRotation } from '../../../src/adapters/log-rotation.js'
import { tmpDir } from '../../helpers/tmp.js'

let dir: string
beforeEach(() => {
  dir = tmpDir('log-rotation-')
})
const LIMIT = 10 * 1024 * 1024

describe('rotateLog', () => {
  it('leaves a file at or under 10 MB alone', () => {
    const log = join(dir, 'bridge.log')
    writeFileSync(log, Buffer.alloc(LIMIT, 'a'))

    expect(rotateLog(log)).toBe(false)
    expect(statSync(log).size).toBe(LIMIT)
    expect(existsSync(`${log}.1`)).toBe(false)
  })

  it('copies a file over 10 MB to .1 and truncates the original to 0 bytes', () => {
    const log = join(dir, 'bridge.log')
    writeFileSync(log, Buffer.alloc(LIMIT + 1, 'a'))

    expect(rotateLog(log)).toBe(true)
    expect(statSync(log).size).toBe(0)
    expect(statSync(`${log}.1`).size).toBe(LIMIT + 1)
  })

  it('keeps 3 files in total: the live file, .1 and .2', () => {
    const log = join(dir, 'bridge.log')
    for (const generation of ['a', 'b', 'c', 'd']) {
      writeFileSync(log, Buffer.alloc(LIMIT + 1, generation))
      rotateLog(log)
    }

    expect(readFileSync(`${log}.1`).subarray(0, 1).toString()).toBe('d')
    expect(readFileSync(`${log}.2`).subarray(0, 1).toString()).toBe('c')
    expect(existsSync(`${log}.3`)).toBe(false)
  })

  it('leaves no zero-filled gap when a writer holding the file open with O_APPEND writes after the rotation', () => {
    const log = join(dir, 'bridge.log')
    writeFileSync(log, Buffer.alloc(LIMIT + 1, 'a'))
    const fd = openSync(log, 'a')
    try {
      rotateLog(log)
      writeSync(fd, 'after\n')
    } finally {
      closeSync(fd)
    }

    expect(readFileSync(log, 'utf8')).toBe('after\n')
  })

  it('does nothing for a path that does not exist', () => {
    expect(rotateLog(join(dir, 'missing.log'))).toBe(false)
  })
})

describe('bridgeLogPaths', () => {
  const stateDir = () => {
    const state = join(dir, '.claude', 'conductor-state')
    mkdirSync(state, { recursive: true })
    return state
  }

  it('names the stdout and stderr logs when fd 1 and fd 2 are those files', () => {
    const state = stateDir()
    const out = join(state, 'docketship-bridge.stdout.log')
    const err = join(state, 'docketship-bridge.stderr.log')
    const fdOut = openSync(out, 'a')
    const fdErr = openSync(err, 'a')
    try {
      expect(bridgeLogPaths({ home: dir, stdoutFd: fdOut, stderrFd: fdErr })).toEqual([out, err])
    } finally {
      closeSync(fdOut)
      closeSync(fdErr)
    }
  })

  it('names no picker-bridge log, even when fd 1 and fd 2 are those files (#1490)', () => {
    const state = stateDir()
    const fdOut = openSync(join(state, 'picker-bridge.stdout.log'), 'a')
    const fdErr = openSync(join(state, 'picker-bridge.stderr.log'), 'a')
    try {
      expect(bridgeLogPaths({ home: dir, stdoutFd: fdOut, stderrFd: fdErr })).toEqual([])
    } finally {
      closeSync(fdOut)
      closeSync(fdErr)
    }
  })

  it('names no path when the fds are some other file', () => {
    const state = stateDir()
    writeFileSync(join(state, 'docketship-bridge.stdout.log'), '')
    writeFileSync(join(state, 'docketship-bridge.stderr.log'), '')
    const other = openSync(join(dir, 'elsewhere.log'), 'a')
    try {
      expect(bridgeLogPaths({ home: dir, stdoutFd: other, stderrFd: other })).toEqual([])
    } finally {
      closeSync(other)
    }
  })

  it('names no path when the state directory has no bridge logs', () => {
    const other = openSync(join(dir, 'elsewhere.log'), 'a')
    try {
      expect(bridgeLogPaths({ home: dir, stdoutFd: other, stderrFd: other })).toEqual([])
    } finally {
      closeSync(other)
    }
  })
})

describe('log rotation for the agent and the hub (docketship#2365)', () => {
  const LIMIT = 10 * 1024 * 1024
  it('names the agent and hub launchd logs when the name option says so, and not the bridge ones', () => {
    const state = join(dir, '.claude', 'conductor-state')
    mkdirSync(state, { recursive: true })
    for (const name of ['agent', 'hub']) {
      const out = join(state, `docketship-${name}.stdout.log`)
      const err = join(state, `docketship-${name}.stderr.log`)
      const fdOut = openSync(out, 'a')
      const fdErr = openSync(err, 'a')
      try {
        expect(bridgeLogPaths({ home: dir, name, stdoutFd: fdOut, stderrFd: fdErr })).toEqual([out, err])
        expect(bridgeLogPaths({ home: dir, stdoutFd: fdOut, stderrFd: fdErr })).toEqual([])
      } finally {
        closeSync(fdOut)
        closeSync(fdErr)
      }
    }
  })

  it('startLogRotation copies a hub log over 10 MB to .1 and truncates it when it starts', () => {
    const state = join(dir, '.claude', 'conductor-state')
    mkdirSync(state, { recursive: true })
    const out = join(state, 'docketship-hub.stdout.log')
    writeFileSync(out, Buffer.alloc(LIMIT + 1, 'a'))
    const fd = openSync(out, 'a')
    try {
      const handle = startLogRotation({ home: dir, name: 'hub', stdoutFd: fd, stderrFd: -1 })
      handle.stop()
    } finally {
      closeSync(fd)
    }
    expect(statSync(out).size).toBe(0)
    expect(statSync(`${out}.1`).size).toBe(LIMIT + 1)
  })
})
