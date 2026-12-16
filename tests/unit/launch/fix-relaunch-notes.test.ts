// A red PR whose spent Fix ended with no push (settled, not listed in T3, worktree gone) or on a merge-hold wait gets one relaunch per head sha: at once when the head is red on checks (docketship#3866), else once the policy lifts the hold.
// The skip note of such a row reads `Fix launches on the next tick`; a row that earns no relaunch keeps the note of its Fix's ending.
import { describe, expect, it } from 'vitest'
import type { AutomationRecord, Row, SubjectKey } from '../../../src/core/model.js'
import { fixDecisionsOf, PICKED_NOTE, type FixInput } from '../../../src/launch/autostart.js'
import { fixSkipNotes } from '../../helpers/fix-note-texts.js'
import { prSnapshot } from '../../helpers/row-feed.js'

const REPO = 'acme/app'
const KEY: SubjectKey = `pr:${REPO}#7`
const SHA = 'sha-7'
const NOW = new Date('2026-11-12T12:00:00.000Z')
const SENT = '2026-11-12T09:00:00.000Z'

const row = (state: unknown): Row =>
  ({ key: KEY, kind: 'pr', repo: REPO, title: KEY, url: 'https://github.com/x', state, presentation: { section: 'ready', label: 'x', actions: [] }, annotations: {}, hidden: false }) as unknown as Row
const idle = { kind: 'idle', t3: 'ok', facts: { kind: 'red', why: ['checks'] } }
const record = (rule: string, at = SENT): AutomationRecord => ({ rule, threadId: KEY, key: SHA, value: null, at }) as AutomationRecord

const input = (over: Partial<FixInput> = {}, state: unknown = idle, automation: AutomationRecord[] = [record('fix')]): FixInput => ({
  rows: [row(state)],
  issues: [],
  prs: [prSnapshot(REPO, 7, { checks: 'failure', headSha: SHA, title: 'Add auth login' })],
  policyOf: () => ({ autostart: { max: 2 } }) as never,
  maxThreads: Number.POSITIVE_INFINITY,
  queued: () => false,
  automation,
  launches: [],
  now: NOW,
  fixEnding: () => 'the Fix ending note',
  ...over,
})
const noteOf = (i: FixInput): string | undefined => fixSkipNotes(i).get(KEY)
const picked = (i: FixInput): boolean => fixDecisionsOf(i).picks.some((p) => p.key === KEY && p.relaunch)

describe('a settled Fix', () => {
  it('reads "Fix launches on the next tick" and picks a relaunch', () => {
    const i = input({ fixSettled: () => true })
    expect(noteOf(i)).toBe(PICKED_NOTE)
    expect(picked(i)).toBe(true)
  })

  it('keeps its ending note once the head had its relaunch', () => {
    const i = input({ fixSettled: () => true }, idle, [record('fix'), record('fix-relaunch')])
    expect(noteOf(i)).toBe('the Fix ending note')
    expect(picked(i)).toBe(false)
  })

  it('keeps its ending note when it was launched under 30 minutes ago', () => {
    expect(noteOf(input({ fixSettled: () => true }, idle, [record('fix', '2026-11-12T11:50:00.000Z')]))).toBe('the Fix ending note')
  })

  it('leaves a checks-only head to the CI rerun until the rerun is recorded', () => {
    const waiting = input({ fixSettled: () => true, rerunsChecks: true })
    expect(noteOf(waiting)).toBe('the Fix ending note')
    const reran = input({ fixSettled: () => true, rerunsChecks: true }, idle, [record('fix'), record('fix-rerun')])
    expect(noteOf(reran)).toBe(PICKED_NOTE)
  })

  it('counts three spent Fix launches as exhausted, with no relaunch', () => {
    const spent = ['a', 'b', SHA].map((sha) => ({ rule: 'fix', threadId: KEY, key: sha, value: null, at: SENT }) as AutomationRecord)
    const i = input({ fixSettled: () => true }, idle, spent)
    expect(noteOf(i)).toBe('3 Fix launches spent')
    expect(picked(i)).toBe(false)
  })
})

describe('a Fix thread whose worktree is gone', () => {
  const gone = { kind: 'busy', work: { kind: 'ended', ending: { kind: 'worktree-missing', path: '/gone', branch: null, checkedOutAt: null } }, facts: { kind: 'red', why: ['checks'] } }

  it('relaunches once from a busy row, as an unsettled pick', () => {
    const i = input({ fixLost: () => true }, gone)
    expect(noteOf(i)).toBe(PICKED_NOTE)
    expect(fixDecisionsOf(i).picks).toEqual([expect.objectContaining({ key: KEY, relaunch: true, unsettled: true })])
  })

  it('leaves the busy row alone when the Fix is not the lost one', () => {
    const i = input({ fixLost: () => false }, gone)
    expect(noteOf(i)).toBeUndefined()
    expect(fixDecisionsOf(i).picks).toEqual([])
  })
})

describe('a Fix that waited on a merge hold', () => {
  const waited = { fixWaitedOnMergeHold: () => true }

  it('relaunches once the repo\'s merge_hold lists no longer hold the PR', () => {
    const i = input({ ...waited, mergeHoldOf: () => ({ hold: [], holdPaths: ['src/db/**'], labels: [] }) })
    expect(noteOf(i)).toBe(PICKED_NOTE)
  })

  const held = { ...waited, mergeHoldOf: () => ({ hold: ['auth'], holdPaths: [], labels: [] }) }
  const redOn = (why: string[]): unknown => ({ ...idle, facts: { kind: 'red', why } })

  it('relaunches a held PR whose head reads red on checks, while a hold pattern still matches the title', () => {
    for (const why of [['checks'], ['checks', 'conflict']]) {
      const i = input(held, redOn(why))
      expect(noteOf(i), why.join('+')).toBe(PICKED_NOTE)
      expect(picked(i), why.join('+')).toBe(true)
    }
  })

  it('relaunches a held conflict-only head, while a hold pattern still matches the title (docketship#4323)', () => {
    const i = input(held, redOn(['conflict']))
    expect(noteOf(i)).toBe(PICKED_NOTE)
    expect(fixDecisionsOf(i).picks).toEqual([expect.objectContaining({ key: KEY, relaunch: true, conflictOnly: true })])
  })

  // docketship#4323: the head had its relaunch on a red check; a later conflict on the same sha still gets one conflict-only Fix.
  it('gives a conflict-only head one conflict-only Fix after a relaunch on red checks, and no second', () => {
    const relaunched = [record('fix'), record('fix-relaunch')]
    expect(picked(input(held, redOn(['conflict']), relaunched))).toBe(true)
    const conflictFixed = [...relaunched, { ...record('fix'), value: 'conflict' } as AutomationRecord]
    expect(picked(input(held, redOn(['conflict']), conflictFixed))).toBe(false)
    expect(picked(input(held, redOn(['checks', 'conflict']), relaunched))).toBe(false)
  })

  it('keeps its note on a held red head that already had its relaunch', () => {
    const i = input(held, idle, [record('fix'), record('fix-relaunch')])
    expect(noteOf(i)).toBe('the Fix ending note')
    expect(picked(i)).toBe(false)
  })

  it('keeps its note when the policy cannot be read', () => {
    expect(noteOf(input(waited))).toBe('the Fix ending note')
  })

  // The Fix thread asked and is not settled, so the row is busy on it. All three fix:other rows of docketship#3866 had this shape.
  describe('whose unsettled thread keeps the row busy', () => {
    const asked = (why: string[]): unknown => ({
      kind: 'busy',
      work: { kind: 'ended', ending: { kind: 'waiting-on', wait: { kind: 'james' }, text: 'merge hold on infra/** (all checks are green on 978c38bd3)' } },
      facts: { kind: 'red', why },
    })

    it('relaunches once on a head red on checks, as an unsettled pick', () => {
      expect(fixDecisionsOf(input(held, asked(['checks']))).picks).toEqual([expect.objectContaining({ key: KEY, relaunch: true, unsettled: true })])
      expect(picked(input(held, asked(['checks']), [record('fix'), record('fix-relaunch')]))).toBe(false)
    })

    it('relaunches once when the Fix recorded on this head started no thread', () => {
      expect(picked(input({ fixLost: () => true }, asked(['checks'])))).toBe(true)
    })

    it('relaunches once on a conflict-only head, as a conflict-only unsettled pick (docketship#4323)', () => {
      expect(fixDecisionsOf(input(held, asked(['conflict']))).picks).toEqual([expect.objectContaining({ key: KEY, relaunch: true, unsettled: true, conflictOnly: true })])
      const conflictFix = { ...record('fix'), value: 'conflict' } as AutomationRecord
      expect(picked(input(held, asked(['conflict']), [conflictFix]))).toBe(false)
      expect(picked(input(held, asked(['conflict']), [conflictFix, record('fix-relaunch')]))).toBe(false)
    })

    // A merge hold stops the merge, not a rebase, so a conflict needs neither a readable policy nor a Fix whose own ending named the hold.
    it('relaunches on a conflict-only head when the recorded Fix did not end on the hold itself', () => {
      expect(picked(input({}, asked(['conflict'])))).toBe(true)
    })

    it('waits when the policy cannot be read', () => {
      expect(picked(input(waited, asked(['checks'])))).toBe(false)
    })
  })
})

describe('the limits of the held conflict-only Fix (docketship#4323)', () => {
  const held = { fixWaitedOnMergeHold: () => true, mergeHoldOf: () => ({ hold: ['auth'], holdPaths: [], labels: [] }) }
  const conflictFix = { ...record('fix'), value: 'conflict' } as AutomationRecord
  const asking = (why: string[], draining: boolean): unknown => ({
    kind: 'busy',
    work: { kind: 'ended', draining, ending: { kind: 'waiting-on', wait: { kind: 'james' }, text: 'merge hold on infra/**' } },
    facts: { kind: 'red', why },
  })

  // docketship#4329 with docketship#4323: a conflict whose only failing check waits on a person is conflict-only, so it has the one conflict-only Fix.
  it('gives a held conflict beside a process-only check no second conflict-only Fix', () => {
    const prs = [prSnapshot(REPO, 7, { checks: 'failure', headSha: SHA, title: 'Add auth login', failingChecks: [{ name: 'moscow-review', signature: 'FAILURE' }] })]
    expect(picked(input({ ...held, prs }, asking(['checks', 'conflict'], false), [record('fix')]))).toBe(true)
    expect(picked(input({ ...held, prs }, asking(['checks', 'conflict'], false), [conflictFix]))).toBe(false)
  })

  // A draining run is still live on the branch: a launch would answer with that thread and spend the head's one try.
  it('waits while the asking run is still draining', () => {
    for (const why of [['conflict'], ['checks']]) expect(picked(input(held, asking(why, true))), why.join()).toBe(false)
  })

  it('still relaunches an idle row once the hold is lifted, after a conflict-only Fix that has had no relaunch', () => {
    const lifted = { fixWaitedOnMergeHold: () => true, mergeHoldOf: () => ({ hold: [], holdPaths: [], labels: [] }) }
    expect(picked(input(lifted, { ...idle, facts: { kind: 'red', why: ['conflict'] } }, [conflictFix]))).toBe(true)
  })

  // A conflict relaunch on a sha whose first Fix was for red checks does not make that sha a conflict-only one for the three-Fix cap.
  it('counts a head whose first Fix was for red checks toward the Fix cap, whatever its relaunch read', () => {
    const spent = ['a', 'b', 'c'].flatMap((sha) => [null, 'conflict'].map((value) => ({ rule: 'fix', threadId: KEY, key: sha, value, at: SENT }) as AutomationRecord))
    expect(noteOf(input({}, idle, spent))).toBe('3 Fix launches spent')
  })
})

// docketship#4324: a Fix that ended `WAITING ON checks` on its own background task and went idle holds no wake, so its row is relaunched once per head sha.
describe('a Fix that ended waiting on its own checks (docketship#4324)', () => {
  const waited = { fixWaitedOnChecks: () => true }

  it('reads "Fix launches on the next tick" and picks one relaunch on an idle red row', () => {
    const i = input(waited)
    expect(noteOf(i)).toBe(PICKED_NOTE)
    expect(fixDecisionsOf(i).picks).toEqual([expect.objectContaining({ key: KEY, relaunch: true })])
  })

  it('relaunches a head red on a conflict as well, with no merge-hold policy read', () => {
    expect(picked(input(waited, { ...idle, facts: { kind: 'red', why: ['checks', 'conflict'] } }))).toBe(true)
  })

  it('relaunches once: the head with a fix-relaunch record keeps its ending note', () => {
    const i = input(waited, idle, [record('fix'), record('fix-relaunch')])
    expect(noteOf(i)).toBe('the Fix ending note')
    expect(picked(i)).toBe(false)
  })

  it('waits out the 30 minutes after the launch', () => {
    expect(picked(input(waited, idle, [record('fix', '2026-11-12T11:50:00.000Z')]))).toBe(false)
  })

  it('leaves a row busy on the live Fix thread alone', () => {
    const live = { kind: 'busy', work: { kind: 'running' }, facts: { kind: 'red', why: ['checks'] } }
    expect(picked(input(waited, live))).toBe(false)
  })

  it('does nothing when the Fix did not end waiting on checks', () => {
    expect(picked(input({ fixWaitedOnChecks: () => false }))).toBe(false)
  })
})

describe('a thread that said it was done on a PR that is red', () => {
  const done = { kind: 'busy', work: { kind: 'ended', ending: { kind: 'claims-done' } }, facts: { kind: 'red', why: ['checks'] } }

  it('relaunches once when the Fix recorded on this head started no thread', () => {
    expect(picked(input({ fixLost: () => true }, done))).toBe(true)
  })
})

// docketship#3204: a PR row busy on a thread that ended on a merge-hold ask, whose facts went red afterwards, is a Fix pick like an idle red row.
describe('a merge-hold ask that went red (docketship#3204)', () => {
  const ask = (facts: unknown): unknown => ({
    kind: 'busy',
    work: { kind: 'ended', ending: { kind: 'waiting-on', wait: { kind: 'james' }, text: 'merge hold: touches infra/** (once CI is green on 6bb6a3f9)' } },
    facts,
  })
  const red = { kind: 'red', why: ['conflict'] }

  it('is picked, with the caps of an idle red row', () => {
    expect(fixDecisionsOf(input({}, ask(red), [])).picks).toEqual([expect.objectContaining({ key: KEY })])
    const spent = [record('fix'), { ...record('fix'), key: 'sha-a' }, { ...record('fix'), key: 'sha-b' }, { ...record('fix'), key: 'sha-c' }] as AutomationRecord[]
    expect(fixDecisionsOf(input({}, ask(red), spent)).picks).toEqual([])
    expect(fixDecisionsOf(input({}, idle, spent)).picks).toEqual([])
  })

  it('keeps the holds of an idle red row', () => {
    expect(fixSkipNotes(input({ policyOf: () => undefined }, ask(red), [])).get(KEY)).toBe(fixSkipNotes(input({ policyOf: () => undefined }, idle, [])).get(KEY))
  })

  it('is not picked while the facts read needs-review, or for another wait', () => {
    expect(fixDecisionsOf(input({}, ask({ kind: 'needs-review', holds: ['x'] }), [])).picks).toEqual([])
    const other = { kind: 'busy', work: { kind: 'ended', ending: { kind: 'waiting-on', wait: { kind: 'james' }, text: 'WAITING ON JAMES: approve the label' } }, facts: red }
    expect(fixDecisionsOf(input({}, other, [])).picks).toEqual([])
  })
})

describe('a PR whose closing story is parked on its budget', () => {
  const STORY = `${REPO}#9` as SubjectKey
  const park = '**Parked:** docketship stopped spending on this story: its hour budget ran out (196.5 of 72 hours).\n\nSpend since the last budget grant: 3 launches.'
  const storyRow = { ...row({ kind: 'idle', t3: 'ok', facts: { kind: 'held' } }), key: STORY, kind: 'story' } as Row
  const world = (parked: string[]): FixInput =>
    input({ rows: [row(idle), storyRow], issues: [{ key: `${REPO}#9`, labels: [], parked } as never], prs: [prSnapshot(REPO, 7, { checks: 'failure', headSha: SHA, closes: [`${REPO}#9`] as never })] }, idle, [])
  it('carries the budget reason on the story note', () => {
    expect(noteOf(world([park.replace('**Parked:** ', '')]))).toBe('story #9 held: its hour budget ran out (196.5 of 72 hours)')
  })
  it('keeps the plain note for a story parked on a question', () => {
    expect(noteOf(world(['Which API?']))).toBe('story #9 held')
  })
})

describe('a row busy on a not-listed Fix whose relaunch is spent (docketship#4808)', () => {
  const busy = (why: string[], at = SENT) => ({ kind: 'busy', t3: 'ok', facts: { kind: 'red', why }, work: { kind: 'failed', why: 'not-listed', at, launch: { kind: 'fix' } } })
  const spent = [record('fix'), record('fix-relaunch')]

  it.each([
    ['past the 30-minute pause', SENT],
    ['inside it', '2026-11-12T11:50:00.000Z'],
  ])('reads the note, %s, and launches and records nothing more on the head sha', (_name, at) => {
    const i = input({}, busy(['checks'], at), spent)
    expect(noteOf(i)).toBe('Fix thread is not listed in T3 after its relaunch')
    expect(fixDecisionsOf(i)).toMatchObject({ picks: [], exhausted: [], deferred: [] })
  })

  it('reads no note on a row red for a reason no Fix launches on', () => {
    expect(noteOf(input({}, busy(['changes-requested']), spent))).toBeUndefined()
  })
})
