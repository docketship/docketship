// docketship#4915: a PR red only on `hygiene`, in a repo whose `fix.skip_checks` leaves `hygiene` out, gets one automatic Fix per head sha. A second red hygiene result on the same head
// sends the row to needs-you, and the card names the recovery. The package default skip list still keeps hygiene person-gated (reqts/fix-skips-process-checks.md).
import { describe, expect, it } from 'vitest'
import type { AutomationRecord, Presentation, Row, SubjectKey } from '../../../src/core/model.js'
import { fixCapSpent, classifyFixNote, redDecision } from '../../../src/core/red-card.js'
import { HYGIENE_FIX_NOTE, hygieneOnlyHead } from '../../../src/core/process-checks.js'
import { fixDecisionsOf, PICKED_NOTE, pickFixRetries, type FixInput } from '../../../src/launch/autostart.js'
import { fixNoteText } from '../../../packages/contracts/src/index.ts'
import { fixSkipNotes } from '../../helpers/fix-note-texts.js'
import { prSnapshot } from '../../helpers/row-feed.js'

const REPO = 'acme/app'
const KEY: SubjectKey = `pr:${REPO}#7`
const NOW = new Date('2026-11-30T12:00:00.000Z')
const failing = (...names: string[]) => names.map((name) => ({ name, signature: 'FAILURE' }))
/** A repo whose `fix.skip_checks` leaves hygiene out, so hygiene is a check a Fix may repair. */
const HYGIENE_FIXABLE = (): readonly string[] => ['moscow-review', 'comment-present']

const row = (why: Array<'checks' | 'conflict'> = ['checks']): Row =>
  ({
    key: KEY,
    kind: 'pr',
    repo: REPO,
    title: KEY,
    url: 'https://github.com/x',
    state: { kind: 'idle', t3: 'ok', facts: { kind: 'red', why } },
    presentation: { section: 'needs-you', need: 'fix', label: 'Red: checks failing', actions: [] },
    annotations: {},
    hidden: false,
  }) as unknown as Row

const input = (checks: string[], over: Partial<FixInput> = {}, prOver: Record<string, unknown> = {}, why: Array<'checks' | 'conflict'> = ['checks']): FixInput => ({
  rows: [row(why)],
  issues: [],
  prs: [prSnapshot(REPO, 7, { checks: 'failure', headSha: 'sha-7', failingChecks: failing(...checks), requestedReviewers: ['kiya-Rah'], ...prOver })],
  policyOf: () => ({ autostart: { max: 2 } }) as never,
  fixSkipChecksOf: HYGIENE_FIXABLE,
  maxThreads: Number.POSITIVE_INFINITY,
  queued: () => false,
  automation: [],
  launches: [],
  now: NOW,
  ...over,
})
const fixOn = (sha: string): AutomationRecord => ({ threadId: KEY, rule: 'fix', key: sha, value: null, at: '2026-11-30T01:00:00.000Z' })
const picks = (i: FixInput): SubjectKey[] => fixDecisionsOf(i).picks.map((p) => p.key)

describe('the first red hygiene result on a head', () => {
  it('launches one Fix before the row reaches needs-you', () => {
    const i = input(['hygiene'])
    expect(picks(i)).toEqual([KEY])
    expect(fixSkipNotes(i).get(KEY)).toBe(PICKED_NOTE)
  })

  it('launches a Fix on a new head sha after an earlier head used its Fix', () => {
    expect(picks(input(['hygiene'], { automation: [fixOn('sha-6')] }))).toEqual([KEY])
  })
})

describe('a second red hygiene result on the same head', () => {
  const spent = (): FixInput => input(['hygiene'], { automation: [fixOn('sha-7')] })

  it('launches no second Fix, and the note names the one automatic Fix', () => {
    expect(picks(spent())).toEqual([])
    expect(fixSkipNotes(spent()).get(KEY)).toBe(fixNoteText(HYGIENE_FIX_NOTE))
  })

  it('gets no escalated Fix, no retry and no rerun', () => {
    for (const kind of ['escalate', 'fix', 'rerun'] as const) expect(pickFixRetries(spent(), () => ({ kind }) as never)).toEqual([])
  })

  it('writes no fix-exhausted record, since the head has used one Fix, not the cap', () => {
    expect(fixDecisionsOf(spent()).exhausted).toEqual([])
  })
})

describe('a red head that fails more than hygiene', () => {
  it('keeps its retry and escalated Fix when a code check fails beside hygiene', () => {
    const i = input(['hygiene', 'test'], { automation: [fixOn('sha-7')] })
    expect(pickFixRetries(i, () => ({ kind: 'escalate' }))).toHaveLength(1)
    expect(fixSkipNotes(i).get(KEY)).not.toBe(fixNoteText(HYGIENE_FIX_NOTE))
  })

  it('keeps its retry when the head also conflicts', () => {
    const i = input(['hygiene'], { automation: [fixOn('sha-7')] }, {}, ['checks', 'conflict'])
    expect(pickFixRetries(i, () => ({ kind: 'escalate' }))).toHaveLength(1)
  })

  it('keeps the default skip: a repo that leaves hygiene person-gated gets no Fix and the process note', () => {
    const i = input(['hygiene'], { fixSkipChecksOf: undefined })
    expect(picks(i)).toEqual([])
    expect(fixSkipNotes(i).get(KEY)).toBe('process checks wait on kiya-Rah: hygiene')
  })
})

describe('hygieneOnlyHead', () => {
  const pr = (names: string[] | undefined) => prSnapshot(REPO, 7, names === undefined ? {} : { failingChecks: failing(...names) })
  it('is true for hygiene alone, in any letter case', () => {
    expect(hygieneOnlyHead(pr(['hygiene']), ['checks'])).toBe(true)
    expect(hygieneOnlyHead(pr(['Hygiene']), ['checks'])).toBe(true)
  })
  it('is false for a second failing check, a conflict, or no failing check read', () => {
    expect(hygieneOnlyHead(pr(['hygiene', 'test']), ['checks'])).toBe(false)
    expect(hygieneOnlyHead(pr(['hygiene']), ['checks', 'conflict'])).toBe(false)
    expect(hygieneOnlyHead(pr(undefined), ['checks'])).toBe(false)
  })
})

describe('the needs-you card for a hygiene head that used its Fix', () => {
  const p = { section: 'needs-you', need: 'fix', primary: 'fix', label: 'Red: checks failing', actions: [{ op: 'fix' }, { op: 'close-pr' }, { op: 'open-pr' }] } as unknown as Presentation

  it('classifies the note', () => {
    expect(classifyFixNote(HYGIENE_FIX_NOTE)).toEqual({ kind: 'hygiene-one-fix' })
  })

  it('counts as a Fix cap spent, so the touchpoint reads fix-exhausted', () => {
    expect(fixCapSpent(HYGIENE_FIX_NOTE)).toBe(true)
  })

  it('names the automatic Fix and the failing check, and offers Run Fix by hand and Close PR with no pick', () => {
    const d = redDecision(p, HYGIENE_FIX_NOTE, [{ name: 'hygiene' }])
    expect(d.question).toBe('The one automatic Fix for hygiene ended, and hygiene still fails. Run a Fix by hand, or close the PR?')
    expect(d.why).toContain('one Fix')
    expect(d.options.map((o) => o.op)).toEqual(['fix', 'close-pr'])
    expect(d.options[0]?.label).toBe('Run Fix by hand')
    expect(d).not.toHaveProperty('pick')
  })
})
