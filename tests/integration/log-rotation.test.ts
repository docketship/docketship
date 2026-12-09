import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, statSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startLogRotation } from '../../src/adapters/log-rotation.js'
import { tmpDir } from '../helpers/tmp.js'

let dir: string
beforeEach(() => {
  vi.useFakeTimers()
  dir = tmpDir('log-rotation-it-')
})
afterEach(() => {
  vi.useRealTimers()
})

const LIMIT = 10 * 1024 * 1024

describe('startLogRotation', () => {
  it('rotates a log that is over 10 MB at start-up and again each minute it grows past 10 MB', () => {
    const state = join(dir, '.claude', 'conductor-state')
    mkdirSync(state, { recursive: true })
    const stderrLog = join(state, 'docketship-bridge.stderr.log')
    const stdoutLog = join(state, 'docketship-bridge.stdout.log')
    const fdOut = openSync(stdoutLog, 'a')
    const fdErr = openSync(stderrLog, 'a')
    writeSync(fdErr, Buffer.alloc(LIMIT + 1, 'a'))

    const rotation = startLogRotation({ home: dir, stdoutFd: fdOut, stderrFd: fdErr })
    try {
      expect(statSync(stderrLog).size).toBe(0)
      expect(statSync(`${stderrLog}.1`).size).toBe(LIMIT + 1)

      writeSync(fdErr, Buffer.alloc(LIMIT + 1, 'b'))
      vi.advanceTimersByTime(60_000)

      expect(statSync(stderrLog).size).toBe(0)
      expect(readFileSync(`${stderrLog}.1`).subarray(0, 1).toString()).toBe('b')
      expect(readFileSync(`${stderrLog}.2`).subarray(0, 1).toString()).toBe('a')
    } finally {
      rotation.stop()
      closeSync(fdOut)
      closeSync(fdErr)
    }
  })

  it('rotates nothing when the fds are not the bridge logs', () => {
    const elsewhere = join(dir, 'terminal.log')
    appendFileSync(elsewhere, Buffer.alloc(LIMIT + 1, 'a'))
    const fd = openSync(elsewhere, 'a')

    const rotation = startLogRotation({ home: dir, stdoutFd: fd, stderrFd: fd })
    try {
      vi.advanceTimersByTime(120_000)
      expect(statSync(elsewhere).size).toBe(LIMIT + 1)
    } finally {
      rotation.stop()
      closeSync(fd)
    }
  })
})
