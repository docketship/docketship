// reqts/fix-skips-process-checks.md: a red head whose failing checks are all process checks (a label, a comment a person writes) gets no Fix,
// no retry, no escalated Fix and no update-branch, and its note names who the wait is on.
import { describe, expect, it } from 'vitest'
import type { AutomationRecord, EnvSnapshot, Row, SubjectKey } from '../../../src/core/model.js'
import { DEFAULT_FIX_SKIP_CHECKS, processWaitOf } from '../../../src/core/process-checks.js'
import { fixDecisionsOf, PICKED_NOTE, pickFixRetries, type FixInput } from '../../../src/launch/autostart.js'
import { fixNoteText } from '../../../packages/contracts/src/index.ts'
import { fixSkipNotes } from '../../helpers/fix-note-texts.js'
import { DEVELOP_GREEN_RULE, DEVELOP_RED_RULE, pickStaleReds } from '../../../src/launch/stale-red.js'
import { envSnapshot, prSnapshot } from '../../helpers/row-feed.js'

const REPO = 'acme/app'
const KEY: SubjectKey = `pr:${REPO}#7`
const NOW = new Date('2026-11-18T12:00:00.000Z')
const failing = (...names: string[]) => names.map((name) => ({ name, signature: 'FAILURE' }))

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
  maxThreads: Number.POSITIVE_INFINITY,
  queued: () => false,
  automation: [],
  launches: [],
  now: NOW,
  ...over,
})
const picks = (i: FixInput): SubjectKey[] => fixDecisionsOf(i).picks.map((p) => p.key)

describe('a red head whose failing checks are all process checks', () => {
  it('gets no Fix, and the note names the reviewer and the checks', () => {
    const i = input(['hygiene', 'moscow-review'])
    expect(picks(i)).toEqual([])
    expect(fixSkipNotes(i).get(KEY)).toBe('process checks wait on kiya-Rah: hygiene, moscow-review')
  })

  it('names a reviewer when no login was requested', () => {
    const i = input(['hygiene'], {}, { requestedReviewers: [] })
    expect(fixSkipNotes(i).get(KEY)).toBe('process checks wait on a reviewer: hygiene')
  })

  it('matches check names without regard to case', () => {
    expect(picks(input(['Hygiene', 'MoSCoW-Review']))).toEqual([])
  })

  it('writes no fix-exhausted record, even with three spent launches on other heads', () => {
    const spent: AutomationRecord[] = ['a', 'b', 'c'].map((sha) => ({ threadId: KEY, rule: 'fix', key: sha, value: null, at: '2026-11-18T01:00:00.000Z' }))
    const decisions = fixDecisionsOf(input(['hygiene'], { automation: spent }))
    expect(decisions.picks).toEqual([])
    expect(decisions.exhausted).toEqual([])
    expect(fixNoteText(decisions.skipped.get(KEY) ?? '')).toBe('process checks wait on kiya-Rah: hygiene')
  })

  it('gets no retry and no escalated Fix after its Fix settled with no push', () => {
    const spent: AutomationRecord[] = [{ threadId: KEY, rule: 'fix', key: 'sha-7', value: null, at: '2026-11-18T01:00:00.000Z' }]
    const i = input(['hygiene'], { automation: spent })
    expect(pickFixRetries(i, () => ({ kind: 'escalate' }))).toEqual([])
    expect(pickFixRetries(i, () => ({ kind: 'rerun' }))).toEqual([])
  })
})

describe('a red head with any other failing check, or a source that read none', () => {
  it('still gets a Fix when a code check fails beside a process check', () => {
    const i = input(['hygiene', 'test'])
    expect(picks(i)).toEqual([KEY])
    expect(fixSkipNotes(i).get(KEY)).toBe(PICKED_NOTE)
  })

  it('still gets a Fix when the head also conflicts', () => {
    expect(picks(input(['hygiene'], {}, {}, ['checks', 'conflict']))).toEqual([KEY])
  })

  it('still gets a Fix when the snapshot read no failing checks', () => {
    expect(picks(input([], {}, { failingChecks: undefined }))).toEqual([KEY])
  })

  it('still gets a Fix when only gate fails, since gate alone has no named cause', () => {
    expect(picks(input(['gate']))).toEqual([KEY])
  })

  // prediction's `gate` (.github/workflows/pipeline.yml:2710) also fails alone on CodeBuild buildspec drift (#596), which a code change fixes.
  it('still gets a Fix when gate fails beside a process check, since gate can fail on a cause a Fix repairs', () => {
    expect(picks(input(['gate', 'hygiene']))).toEqual([KEY])
  })

  it('still gets a Fix when docketship/done-when fails: since #3837 that status fails on a cmd: or journey: item, which a Fix repairs', () => {
    expect(picks(input(['docketship/done-when', 'hygiene']))).toEqual([KEY])
  })
})

describe('the repo policy list', () => {
  it('replaces the default: an empty list restores the Fix', () => {
    expect(picks(input(['hygiene'], { fixSkipChecksOf: () => [] }))).toEqual([KEY])
  })

  it('adds a name: a repo whose Done-when items are all owner: lists the done-check', () => {
    const i = input(['docketship/done-when', 'hygiene'], { fixSkipChecksOf: () => [...DEFAULT_FIX_SKIP_CHECKS, 'docketship/done-when'] })
    expect(picks(i)).toEqual([])
  })

  it('defaults to moscow-review, hygiene and comment-present', () => {
    expect([...DEFAULT_FIX_SKIP_CHECKS]).toEqual(['moscow-review', 'hygiene', 'comment-present'])
  })
})

describe('processWaitOf', () => {
  const pr = (names: string[], reviewers: string[] = []) => prSnapshot(REPO, 7, { failingChecks: failing(...names), requestedReviewers: reviewers })
  it('is null for a head with no failing check read', () => {
    expect(processWaitOf(prSnapshot(REPO, 7), ['checks'], DEFAULT_FIX_SKIP_CHECKS)).toBeNull()
  })
  it('returns the checks in failing order and the first requested reviewer', () => {
    expect(processWaitOf(pr(['moscow-review', 'hygiene'], ['djcurran17', 'kiya-Rah']), ['checks'], DEFAULT_FIX_SKIP_CHECKS)).toEqual({ who: 'djcurran17', checks: ['moscow-review', 'hygiene'] })
  })
})

describe('update-branch on a process-only head', () => {
  const at = (iso: string): string => iso
  const automation: AutomationRecord[] = [
    { threadId: REPO, rule: DEVELOP_RED_RULE, key: 'develop', value: null, at: at('2026-11-18T08:00:00.000Z') },
    { threadId: REPO, rule: DEVELOP_GREEN_RULE, key: 'develop', value: null, at: at('2026-11-18T10:00:00.000Z') },
  ]
  const stale = (names: string[], skipChecksOf?: (repo: string) => readonly string[]) =>
    pickStaleReds({
      rows: [row()],
      prs: [prSnapshot(REPO, 7, { checks: 'failure', headSha: 'sha-7', checksAt: '2026-11-18T09:00:00.000Z', failingChecks: failing(...names) })],
      issues: [],
      envs: [envSnapshot(REPO, 'develop', { checks: 'success' }) as EnvSnapshot],
      automation,
      policyOf: () => ({ autostart: { max: 2 }, mergeHold: { hold: [], holdPaths: [], labels: [] } }),
      ...(skipChecksOf === undefined ? {} : { fixSkipChecksOf: skipChecksOf }),
    }).map((p) => p.key)
  it('picks a head that fails a code check in the develop window', () => {
    expect(stale(['test'])).toEqual([KEY])
  })
  it('skips a head that fails only process checks', () => {
    expect(stale(['hygiene', 'moscow-review'])).toEqual([])
  })
  it('picks the head again when the repo lists no process check', () => {
    expect(stale(['hygiene'], () => [])).toEqual([KEY])
  })
})
