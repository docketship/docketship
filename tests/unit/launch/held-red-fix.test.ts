// docketship#3204: a PR row busy on a thread that ended `WAITING ON JAMES: merge hold ...`, whose facts then went red, is a Fix pick under the caps of an idle red row.
// A held PR that still reads needs-review (green) is no pick, and neither is a red row whose thread waits on James for something else.
import { describe, expect, it } from 'vitest'
import type { AutomationRecord, Row, SubjectKey } from '../../../src/core/model.js'
import { fixSkipNeedsPerson } from '../../../src/core/fix-skip-note.js'
import { fixDecisionsOf, PICKED_NOTE, type FixInput, fixSkipNotes as rawFixSkipNotes } from '../../../src/launch/autostart.js'
import { fixNoteText } from '../../../packages/contracts/src/index.ts'
import { fixSkipNotes } from '../../helpers/fix-note-texts.js'
import { envSnapshot, prSnapshot } from '../../helpers/row-feed.js'

const REPO = 'acme/app'
const KEY: SubjectKey = `pr:${REPO}#7`
const SHA = 'sha-7'
const NOW = new Date('2026-11-12T12:00:00.000Z')

const row = (state: unknown): Row =>
  ({ key: KEY, kind: 'pr', repo: REPO, title: KEY, url: 'https://github.com/x', state, presentation: { section: 'needs-you', label: 'x', actions: [] }, annotations: {}, hidden: false }) as unknown as Row
const heldBy = (text: string, facts: unknown) => ({
  kind: 'busy',
  facts,
  work: { kind: 'ended', draining: false, thread: { threadId: 't', createdAt: '2026-11-12T01:00:00.000Z' }, ending: { kind: 'waiting-on', pr: null, text, wait: { kind: 'james' } } },
})
const ASK = 'merge hold touches services/releases/migrations/** and infra/** (once CI is green on 6bb6a3f9)'
const conflict = { kind: 'red', why: ['conflict'] }
const input = (state: unknown, over: Partial<FixInput> = {}, automation: AutomationRecord[] = []): FixInput => ({
  rows: [row(state)],
  issues: [],
  prs: [prSnapshot(REPO, 7, { checks: 'success', mergeable: 'CONFLICTING', headSha: SHA })],
  policyOf: () => ({ autostart: { max: 2 } }) as never,
  maxThreads: Number.POSITIVE_INFINITY,
  queued: () => false,
  automation,
  launches: [],
  now: NOW,
  ...over,
})
const record = (rule: string, key = SHA): AutomationRecord => ({ rule, threadId: KEY, key, value: null, at: '2026-11-12T01:02:00.000Z' }) as AutomationRecord

describe('a held PR that went red after its merge ask', () => {
  it('is a Fix pick, a conflict-only one for a conflict', () => {
    expect(fixDecisionsOf(input(heldBy(ASK, conflict))).picks).toEqual([expect.objectContaining({ key: KEY, headSha: SHA, conflictOnly: true, unsettled: true })])
  })

  it('is a Fix pick for a failing check', () => {
    const i = input(heldBy(ASK, { kind: 'red', why: ['checks'] }), { prs: [prSnapshot(REPO, 7, { checks: 'failure', headSha: SHA })] })
    expect(fixDecisionsOf(i).picks).toEqual([expect.objectContaining({ key: KEY, conflictOnly: false })])
    expect(fixSkipNotes(i).get(KEY)).toBe(PICKED_NOTE)
  })

  it('draws on the bridge thread cap like an idle red row', () => {
    const i = input(heldBy(ASK, conflict), { maxThreads: 3, running: { total: 3 } as never })
    expect(fixDecisionsOf(i).picks).toEqual([])
    expect(fixSkipNotes(i).get(KEY)).toBe('bridge full 3 of 3')
  })

  // docketship#4323: a spent head that turns to a conflict gets one conflict-only Fix; one that already had it gets no second.
  it('gets one conflict-only Fix on a head sha whose earlier Fix was not conflict-only', () => {
    expect(fixDecisionsOf(input(heldBy(ASK, conflict), {}, [record('fix')])).picks).toEqual([expect.objectContaining({ key: KEY, headSha: SHA, conflictOnly: true, relaunch: true })])
  })

  it('gets no second conflict-only Fix on a head sha', () => {
    const i = input(heldBy(ASK, conflict), { fixEnding: () => 'the Fix ending note' }, [{ ...record('fix'), value: 'conflict' } as AutomationRecord])
    expect(fixDecisionsOf(i).picks).toEqual([])
    expect(fixSkipNotes(i).get(KEY)).toBe('the Fix ending note')
  })

  it('is exhausted after three spent Fix launches', () => {
    const spent = ['a', 'b', 'c'].map((sha) => record('fix', sha))
    const i = input(heldBy(ASK, { kind: 'red', why: ['checks'] }), { prs: [prSnapshot(REPO, 7, { checks: 'failure', headSha: SHA })] }, spent)
    expect(fixDecisionsOf(i).picks).toEqual([])
    expect(fixSkipNotes(i).get(KEY)).toBe('3 Fix launches spent')
  })

  it('carries the blocking-label note and gets no Fix when a closed story is on hold', () => {
    const i = input(heldBy(ASK, conflict), { prs: [prSnapshot(REPO, 7, { checks: 'success', mergeable: 'CONFLICTING', headSha: SHA, labels: ['needs-decision'] })] })
    expect(fixDecisionsOf(i).picks).toEqual([])
    expect(fixSkipNotes(i).get(KEY)).toBe(`PR #7 needs-decision`)
  })

  it('is no pick while the held PR reads needs-review (green)', () => {
    const i = input(heldBy(ASK, { kind: 'needs-review', holds: ['infra/**'] }), { prs: [prSnapshot(REPO, 7, { headSha: SHA })] })
    expect(fixDecisionsOf(i).picks).toEqual([])
    expect(fixSkipNotes(i).get(KEY)).toBeUndefined()
  })

  it('is no pick when the thread waits on James for something else', () => {
    const i = input(heldBy('add the secret in repo settings (Claude has no admin access)', conflict))
    expect(fixDecisionsOf(i).picks).toEqual([])
  })

  it('is no pick while a thread still works on the row', () => {
    const working = { kind: 'busy', facts: conflict, work: { kind: 'working', thread: { threadId: 't', createdAt: '2026-11-12T01:00:00.000Z' } } }
    expect(fixDecisionsOf(input(working)).picks).toEqual([])
  })
})

// docketship#3208: the hub words a skipped held-red row from the scan's note, and `fixSkipNeedsPerson` reads that note. These cases pin the predicate to the notes `scanFixes` writes.
describe('which skip notes of a held-red row need a person (docketship#3208)', () => {
  const noteOf = (i: FixInput): string | undefined => rawFixSkipNotes(i).get(KEY)

  it('reads a blocking label on the PR, a spent launch cap and a conflict-only run as a person\'s', () => {
    const labelled = input(heldBy(ASK, conflict), { prs: [prSnapshot(REPO, 7, { checks: 'success', mergeable: 'CONFLICTING', headSha: SHA, labels: ['needs-decision'] })] })
    expect(fixSkipNeedsPerson(noteOf(labelled) ?? '')).toBe(true)
    const spent = ['a', 'b', 'c'].map((sha) => record('fix', sha))
    const checks = input(heldBy(ASK, { kind: 'red', why: ['checks'] }), { prs: [prSnapshot(REPO, 7, { checks: 'failure', headSha: SHA })] }, spent)
    expect(fixNoteText(noteOf(checks) ?? '')).toBe('3 Fix launches spent')
    expect(fixSkipNeedsPerson(noteOf(checks) ?? '')).toBe(true)
  })

  it('reads a full bridge, a spent head sha and a picked row as no one\'s', () => {
    const full = input(heldBy(ASK, conflict), { maxThreads: 3, running: { total: 3 } as never })
    expect(fixSkipNeedsPerson(noteOf(full) ?? '')).toBe(false)
    expect(fixSkipNeedsPerson(noteOf(input(heldBy(ASK, conflict), { fixEnding: () => 'Fix settled with no push' }, [record('fix')])) ?? '')).toBe(false)
    expect(fixSkipNeedsPerson(PICKED_NOTE)).toBe(false)
    expect(fixSkipNeedsPerson(noteOf(input(heldBy(ASK, conflict), { policyOf: () => undefined })) ?? '')).toBe(false)
  })
})

// docketship#4679: a held, conflicting row whose Fix is used up gets the rebase message (`heldRebaseDue`), so the Fix scan starts no extra Fix on that branch beside it.
describe('a held conflicting PR with no Fix left', () => {
  const at = (rule: string, value: string | null): AutomationRecord => ({ rule, threadId: KEY, key: SHA, value, at: '2026-11-12T01:02:00.000Z' }) as AutomationRecord

  it('gets no extra Fix while its row waits on the merge ask', () => {
    const records = [at('fix', 'conflict'), at('fix-relaunch', null), at('fix-noop-base', 'base-1'), at('fix-base-retry', 'base-1'), at('fix-exhausted', 'base-1')]
    const others = ['a', 'b'].map((sha) => ({ rule: 'fix', threadId: KEY, key: sha, value: 'conflict', at: '2026-11-12T01:00:00.000Z' }) as AutomationRecord)
    // The same records on an idle row get the extra Fix, so the merge ask alone holds it here.
    expect(fixDecisionsOf(input({ kind: 'idle', t3: 'ok', facts: conflict }, { envs: [envSnapshot(REPO, 'develop', { sha: 'base-2' })], fixNewest: () => 'settled' }, [...others, ...records])).picks).toHaveLength(1)
    const i = input(heldBy(ASK, conflict), { envs: [envSnapshot(REPO, 'develop', { sha: 'base-2' })], fixNewest: () => 'settled' }, [...others, ...records])
    expect(fixDecisionsOf(i).picks).toEqual([])
    // No later base tip gets it a Fix while the ask stands, so the note promises none.
    expect(fixSkipNotes(i).get(KEY)).toBe('3 conflict-only Fix launches in a row')
  })
})
