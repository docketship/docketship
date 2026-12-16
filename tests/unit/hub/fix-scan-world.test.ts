// docketship#2907: the Fix scan reads the ledger through an index and shares one scan between a tick's picks. Its answers equal the ones `tests/fixtures/fix-scan/world-2000.golden.json`
// holds, written from the scan as it stood before the index (every call walked every automation record for each red PR row).
import { readFileSync, writeFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { fixDecisionsOf, pickFixRetries, type FixInput } from '../../../src/launch/autostart.js'
import { fixSkipNotes } from '../../helpers/fix-note-texts.js'
import { fixWorld } from '../../helpers/fix-scan-world.js'

const GOLDEN = new URL('../../fixtures/fix-scan/world-2000.golden.json', import.meta.url)

const answers = (input: FixInput) => ({
  picks: fixDecisionsOf(input).picks,
  exhausted: fixDecisionsOf(input).exhausted,
  deferred: fixDecisionsOf(input).deferred,
  notes: [...fixSkipNotes(input)].sort(([a], [b]) => a.localeCompare(b)),
  retries: pickFixRetries(input, (_key, _pr, why) => (why.includes('checks') ? { kind: 'rerun' } : null) as never),
})

describe('the Fix scan over a 2,000-row world', () => {
  it('answers as the golden file says, with no thread limit and with a limit of 5 and an hourly budget of 8', () => {
    const got = { unbounded: answers(fixWorld().input), capped: answers(fixWorld({ maxThreads: 5, slotBudget: 8 }).input) }
    if (process.env.WRITE_GOLDEN === '1') writeFileSync(GOLDEN, `${JSON.stringify(got, null, 1)}\n`)
    expect(JSON.parse(JSON.stringify(got))).toEqual(JSON.parse(readFileSync(GOLDEN, 'utf8')))
    // The world is not degenerate: it holds picks, an exhaustion, a deferral and every kind of skip note.
    expect(got.unbounded.picks.length).toBeGreaterThan(5)
    expect(got.unbounded.exhausted.length).toBeGreaterThan(0)
    expect(got.unbounded.deferred.length).toBeGreaterThan(0)
    expect(new Set(got.unbounded.notes.map(([, note]) => note.replace(/\d+/g, 'N'))).size).toBeGreaterThan(6)
  })
})

/** An array that counts the elements read from it (`for..of`, `.some`, `.filter` and `[i]` all read an index). */
const counted = <T>(items: readonly T[]): { list: readonly T[]; reads: () => number } => {
  let reads = 0
  const list = new Proxy([...items], { get: (target, prop, receiver) => { if (typeof prop === 'string' && /^\d+$/.test(prop)) reads++; return Reflect.get(target, prop, receiver) } })
  return { list, reads: () => reads }
}

describe('a rows compute after one thread changed (docketship#2907)', () => {
  it('reads no ledger record for the notes while the ledger array is the same, and its notes equal a scan with no kept index', () => {
    const w = fixWorld()
    const ledger = counted(w.input.automation)
    const first = fixSkipNotes({ ...w.input, automation: ledger.list })
    expect(ledger.reads()).toBe(5000)
    // One thread moved: its story row is a new object, the ledger is the array it was.
    const moved = w.input.rows.map((row) => (row.key === 'story:acme/app#10' ? { ...row, title: 'moved' } : row))
    const before = ledger.reads()
    const second = fixSkipNotes({ ...w.input, rows: moved, automation: ledger.list })
    expect(ledger.reads() - before).toBe(0)
    expect([...second]).toEqual([...first])
    // A copy of the ledger has no kept index: the same notes come from a full scan.
    expect([...fixSkipNotes({ ...w.input, rows: moved, automation: [...w.input.automation] })]).toEqual([...first])
  })

  it('reads a record the ledger gained after the index was built', () => {
    const w = fixWorld()
    const automation = [...w.input.automation]
    const pick = fixDecisionsOf({ ...w.input, automation }).picks[0]
    if (pick === undefined) throw new Error('the world holds no pick')
    expect(fixSkipNotes({ ...w.input, automation }).get(pick.key)).toBe('Fix launches on the next tick')
    automation.push({ rule: 'fix', threadId: pick.key, key: pick.headSha, value: null, at: '2026-11-10T11:00:00.000Z' } as never)
    expect(fixSkipNotes({ ...w.input, automation }).get(pick.key)).toBe('Fix already launched on this head sha')
  })
})

describe('the picks of one tick (docketship#2907)', () => {
  it('come from one scan: the exhaustions, deferrals, picks and notes read each issue once and each PR twice', () => {
    const w = fixWorld()
    const issues = counted(w.input.issues)
    const prs = counted(w.input.prs)
    const input = { ...w.input, issues: issues.list, prs: prs.list }
    const all = fixDecisionsOf(input)
    expect(issues.reads()).toBeLessThanOrEqual(w.input.issues.length)
    // One pass indexes the PRs by key and one the `auto` PRs by repo and base; a walk over the PRs for each conflicting row read them 15 more times.
    expect(prs.reads()).toBeLessThanOrEqual(2 * w.input.prs.length)
    expect(all.picks.length).toBeGreaterThan(0)
    expect(all.exhausted.length).toBeGreaterThan(0)
    expect(all.deferred.length).toBeGreaterThan(0)
    expect(all.skipped.size).toBeGreaterThan(0)
  })
})
