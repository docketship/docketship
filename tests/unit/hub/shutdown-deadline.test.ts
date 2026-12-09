// docketship#5214: `hub serve` gives its shutdown 10 s. A step still running then is named in the log and the process exits anyway, so systemd's 90 s SIGKILL never decides the stop.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SHUTDOWN_DEADLINE_MS, startShutdownDeadline } from '../../../packages/hub/src/shutdown-deadline.ts'

const schedule = (run: () => void, ms: number): (() => void) => {
  const timer = setTimeout(run, ms)
  return () => clearTimeout(timer)
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('shutdown deadline (docketship#5214)', () => {
  it('is 10 s', () => {
    expect(SHUTDOWN_DEADLINE_MS).toBe(10_000)
  })

  it('logs the step still running at 10 s and exits 1', () => {
    const lines: string[] = []
    const exits: number[] = []
    const deadline = startShutdownDeadline({ log: (line) => lines.push(line), exit: (code) => exits.push(code), schedule, openHandles: () => [] })
    deadline.step('owner lease release')
    deadline.step('hub: agent disconnect writes')
    vi.advanceTimersByTime(SHUTDOWN_DEADLINE_MS - 1)
    expect(exits).toEqual([])
    vi.advanceTimersByTime(1)
    expect(exits).toEqual([1])
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('10 s')
    expect(lines[0]).toContain('hub: agent disconnect writes')
    expect(lines[0]).not.toContain('owner lease release')
  })

  it('exits with the finished code and names what is still open when every step finished but the process is still up at 10 s', () => {
    const lines: string[] = []
    const exits: number[] = []
    const deadline = startShutdownDeadline({ log: (line) => lines.push(line), exit: (code) => exits.push(code), schedule, openHandles: () => ['TCPSocketWrap', 'Timeout'] })
    deadline.step('hub: hub store close')
    deadline.finished(0)
    vi.advanceTimersByTime(SHUTDOWN_DEADLINE_MS)
    expect(exits).toEqual([0])
    expect(lines[0]).toContain('every step finished')
    expect(lines[0]).toContain('TCPSocketWrap, Timeout')
  })

  it('does nothing once cancelled', () => {
    const exits: number[] = []
    const deadline = startShutdownDeadline({ log: () => undefined, exit: (code) => exits.push(code), schedule, openHandles: () => [] })
    deadline.step('hub: app teardown')
    deadline.cancel()
    vi.advanceTimersByTime(SHUTDOWN_DEADLINE_MS * 2)
    expect(exits).toEqual([])
  })
})
