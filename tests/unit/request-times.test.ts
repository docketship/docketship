// docketship#1896: `docketship request-times --log <file> --now <epoch ms>` prints the longest Settings first-card API time in the hour before `--now`,
// read from the `request:` lines the bridge writes (src/shell/request-timer.ts).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { requestTimesMain } from '../../src/cli/commands/request-times.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const NOW = 1_800_000_000_000
const MINUTE = 60_000

function logWith(lines: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'request-times-'))
  dirs.push(dir)
  const file = join(dir, 'bridge.stderr.log')
  writeFileSync(file, `${lines.join('\n')}\n`)
  return file
}

const line = (agoMs: number, path: string, ms: number, status = 200): string => `request: at=${NOW - agoMs} path=${path} status=${status} ms=${ms}`

function run(args: string[]): { code: number; out: string[]; err: string[] } {
  const out: string[] = []
  const err: string[] = []
  const code = requestTimesMain(args, { out: (l) => out.push(l), err: (l) => err.push(l) })
  return { code, out, err }
}

describe('docketship request-times', () => {
  it('prints the longest first-card time in the hour, ignoring other paths and older lines', () => {
    const log = logWith([
      line(5 * MINUTE, '/api/me/viewer', 40),
      line(10 * MINUTE, '/api/repos/projects', 2100),
      line(20 * MINUTE, '/api/me/prefs', 15),
      line(30 * MINUTE, '/api/rows', 9000),
      line(90 * MINUTE, '/api/me/viewer', 8000),
      'loop-delay: ms=1500',
      'derive: end at=1 ms=5',
    ])
    const result = run(['--log', log, '--now', String(NOW)])
    expect(result).toEqual({ code: 0, out: ['longest Settings first-card API time in the last hour: 2100 ms (/api/repos/projects), 3 calls'], err: [] })
  })

  it('counts a query string on the path as the same path', () => {
    const log = logWith([line(MINUTE, '/api/me/viewer?x=1', 70)])
    expect(run(['--log', log, '--now', String(NOW)]).out).toEqual(['longest Settings first-card API time in the last hour: 70 ms (/api/me/viewer), 1 call'])
  })

  it('exits 1 and says so when the window holds no Settings line', () => {
    const log = logWith([line(MINUTE, '/api/rows', 50), line(120 * MINUTE, '/api/me/viewer', 50)])
    const result = run(['--log', log, '--now', String(NOW)])
    expect(result.code).toBe(1)
    expect(result.out).toEqual([])
    expect(result.err[0]).toMatch(/no Settings first-card `request:` line in the hour before/)
  })

  it('exits 1 with usage when --log or --now is missing', () => {
    const result = run(['--log', logWith([])])
    expect(result.code).toBe(1)
    expect(result.err[0]).toMatch(/^usage: docketship request-times --log <file> --now <epoch ms>/)
  })
})
