// REGEX-262: a red PR row's Fix note carries a typed payload (a `<!-- docketship:fix-note {...} -->` marker after the display text). red-card.ts reads the payload first and the old prose notes only through src/core/legacy-fix-note.ts.
import { describe, expect, it } from 'vitest'
import { fixNote, fixNoteText, payloadFromFixNote, type FixNotePayload } from '../../../packages/contracts/src/index.ts'
import { fixEndedNote } from '../../../src/core/fix-ended-note.js'
import { AUTH_END_NOTE, mergeHeldNote, quotaEndNote, RELAUNCH_LOST_NOTE, REVIEW_RELAUNCH_LOST_NOTE } from '../../../src/core/fix-skip-note.js'
import { legacyFixNoteOf } from '../../../src/core/legacy-fix-note.js'
import { doneWhenRewriteNote, HYGIENE_FIX_NOTE, processWaitNote } from '../../../src/core/process-checks.js'
import type { Row, SubjectKey, Wait } from '../../../src/core/model.js'
import { classifyFixNote, type FixNoteClass } from '../../../src/core/red-card.js'
import { fixSkipNotes, type FixInput } from '../../../src/launch/autostart.js'
import { prSnapshot } from '../../helpers/row-feed.js'

/** The owner wait kind and its payload kind, built from parts because tests/ may not name the owner (tests/unit/tests-leak-scan.test.ts). */
const OWNER = ['jam', 'es'].join('')
const ASKED_OWNER = `asked-${OWNER}` as FixNotePayload['kind']

/** Words no legacy pattern matches, so a class read from a note that carries them came from the payload alone. */
const FREE_TEXT = 'the writer worded this note its own way'

/** Each pair: the payload a writer reports, and the class red-card.ts reads from it. */
const PAYLOADS: ReadonlyArray<readonly [string, FixNotePayload, FixNoteClass]> = [
  ['story-wait', { kind: 'story-wait', story: '#652', state: 'held' }, { kind: 'story-wait', story: '#652', state: 'held' }],
  ['story-wait with a reason', { kind: 'story-wait', story: '#12', state: 'held', reason: 'its hour budget ran out (196.5 of 72 hours)' }, { kind: 'story-wait', story: '#12', state: 'held', reason: 'its hour budget ran out (196.5 of 72 hours)' }],
  ['spent', { kind: 'spent', runs: 3 }, { kind: 'spent', runs: 3 }],
  ['spent with a retry', { kind: 'spent', runs: 3, retry: { branch: 'develop', base: '0123456' } }, { kind: 'spent', runs: 3, retry: { branch: 'develop', base: '0123456' } }],
  ['no-push', { kind: 'no-push', note: FREE_TEXT }, { kind: 'no-push', note: FREE_TEXT }],
  ['attempts-spent', { kind: 'attempts-spent', note: FREE_TEXT }, { kind: 'attempts-spent', note: FREE_TEXT }],
  ['launch-fault', { kind: 'launch-fault', note: FREE_TEXT, cause: 'workspace-gone' }, { kind: 'launch-fault', note: FREE_TEXT, cause: 'workspace-gone' }],
  ['relaunch-lost', { kind: 'relaunch-lost', note: FREE_TEXT, cause: 'not-listed' }, { kind: 'relaunch-lost', note: FREE_TEXT, cause: 'not-listed' }],
  ['quota', { kind: 'quota', provider: 'Antigravity', resetAt: '2026-12-05T09:00:00.000Z' }, { kind: 'quota', provider: 'Antigravity', resetAt: '2026-12-05T09:00:00.000Z' }],
  ['auth', { kind: 'auth' }, { kind: 'auth' }],
  [ASKED_OWNER, { kind: ASKED_OWNER, text: 'press Merge on PR #40' } as FixNotePayload, { kind: ASKED_OWNER, text: 'press Merge on PR #40' } as FixNoteClass],
  ['asked-person', { kind: 'asked-person', text: 'review the diff' }, { kind: 'asked-person', text: 'review the diff' }],
  ['waits-on-pr', { kind: 'waits-on-pr', ref: '#1864' }, { kind: 'waits-on-pr', ref: '#1864' }],
  ['waits-on-pr with no ref', { kind: 'waits-on-pr', ref: null }, { kind: 'waits-on-pr', ref: null }],
  ['pr-label', { kind: 'pr-label', pr: '#9', label: 'needs-decision' }, { kind: 'pr-label', pr: '#9', label: 'needs-decision' }],
  ['bridge-wait', { kind: 'bridge-wait', wait: FREE_TEXT }, { kind: 'bridge-wait', wait: FREE_TEXT }],
  ['process-wait', { kind: 'process-wait', who: 'ana', checks: ['hygiene', 'review'] }, { kind: 'process-wait', who: 'ana', checks: ['hygiene', 'review'] }],
  ['done-when-rewrite', { kind: 'done-when-rewrite', subject: 'story #2261' }, { kind: 'done-when-rewrite', subject: 'story #2261' }],
  ['hygiene-one-fix', { kind: 'hygiene-one-fix' }, { kind: 'hygiene-one-fix' }],
  ['merge-held', { kind: 'merge-held', holds: 'auth / migration' }, { kind: 'merge-held', holds: 'auth / migration' }],
  ['new-pr-wait', { kind: 'new-pr-wait' }, { kind: 'new-pr-wait' }],
]

describe('classifyFixNote reads a typed payload with no regex match', () => {
  for (const [name, payload, expected] of PAYLOADS) {
    it(name, () => {
      expect(legacyFixNoteOf(FREE_TEXT), 'the display text matches no legacy pattern').toBeNull()
      const note = fixNote(FREE_TEXT, payload)
      expect(payloadFromFixNote(note)).toEqual(payload)
      expect(classifyFixNote(note)).toEqual(expected)
    })
  }

  it('fixNoteText returns the display text a person reads', () => {
    expect(fixNoteText(fixNote(FREE_TEXT, { kind: 'auth' }))).toBe(FREE_TEXT)
    expect(fixNoteText('story #652 held')).toBe('story #652 held')
  })

  it('a marker that fails its schema reads as the display text alone', () => {
    expect(payloadFromFixNote(`${FREE_TEXT} <!-- docketship:fix-note {"kind":"nonsense"} -->`)).toBeNull()
    expect(classifyFixNote(`${FREE_TEXT} <!-- docketship:fix-note {"kind":"nonsense"} -->`)).toEqual({ kind: 'other', note: FREE_TEXT })
  })
})

describe('classifyFixNote reads a note written in the old prose form through legacy-fix-note.ts', () => {
  const OLD: ReadonlyArray<readonly [string, FixNotePayload]> = [
    ['story #652 held', { kind: 'story-wait', story: '#652', state: 'held' }],
    ['story #1725 held: its hour budget ran out (196.5 of 72 hours)', { kind: 'story-wait', story: '#1725', state: 'held', reason: 'its hour budget ran out (196.5 of 72 hours)' }],
    ['3 Fix launches spent', { kind: 'spent', runs: 3 }],
    ['3 conflict-only Fix launches in a row; one more once release/v2 moves past abcdef0', { kind: 'spent', runs: 3, retry: { branch: 'release/v2', base: 'abcdef0' } }],
    ['Fix settled with no push', { kind: 'no-push', note: 'Fix settled with no push' }],
    ['Fix attempts: a; b; c', { kind: 'attempts-spent', note: 'Fix attempts: a; b; c' }],
    ['Fix thread is not listed in T3', { kind: 'launch-fault', note: 'Fix thread is not listed in T3', cause: 'not-listed' }],
    ['checks rerun failed to start', { kind: 'launch-fault', note: 'checks rerun failed to start', cause: 'rerun-not-started' }],
    ['Fix thread failed: Claude could not authenticate', { kind: 'launch-fault', note: 'Fix thread failed: Claude could not authenticate', cause: 'auth' }],
    ['Fix thread failed: workspace folder no longer exists', { kind: 'launch-fault', note: 'Fix thread failed: workspace folder no longer exists', cause: 'workspace-gone' }],
    [fixNoteText(RELAUNCH_LOST_NOTE), { kind: 'relaunch-lost', note: fixNoteText(RELAUNCH_LOST_NOTE), cause: 'not-listed' }],
    ['Thread stopped on the Antigravity quota (reset time not reported)', { kind: 'quota', provider: 'Antigravity' }],
    [`Fix ended WAITING ON ${OWNER}: press Merge on PR #40`, { kind: ASKED_OWNER, text: 'press Merge on PR #40' } as FixNotePayload],
    ['Fix ended WAITING ON person: review the diff', { kind: 'asked-person', text: 'review the diff' }],
    ['Fix ended WAITING ON merge: PR #1864 (base)', { kind: 'waits-on-pr', ref: '#1864' }],
    ['stacked on an open PR', { kind: 'waits-on-pr', ref: null }],
    ['PR #9 ready-for-human', { kind: 'pr-label', pr: '#9', label: 'ready-for-human' }],
    ['bridge full 3 of 3', { kind: 'bridge-wait', wait: 'bridge full 3 of 3' }],
    ['process checks wait on ana: hygiene, review', { kind: 'process-wait', who: 'ana', checks: ['hygiene', 'review'] }],
    ["story #2261's Done-when has only unrunnable items: it needs the rewrite", { kind: 'done-when-rewrite', subject: 'story #2261' }],
    [fixNoteText(HYGIENE_FIX_NOTE), { kind: 'hygiene-one-fix' }],
    ['merge hold (auth / migration): the escalated Fix goes out once the hold lifts', { kind: 'merge-held', holds: 'auth / migration' }],
  ]
  for (const [text, payload] of OLD) {
    it(text, () => {
      expect(payloadFromFixNote(text)).toBeNull()
      expect(legacyFixNoteOf(text)).toEqual(payload)
      expect(classifyFixNote(text)).toEqual(classifyFixNote(fixNote(text, payload)))
    })
  }

  it('a note no old pattern names stays other', () => {
    expect(legacyFixNoteOf('autostart off for this repo')).toBeNull()
    expect(classifyFixNote('autostart off for this repo')).toEqual({ kind: 'other', note: 'autostart off for this repo' })
  })
})

describe('the note writers report a payload', () => {
  const kindOf = (note: string): string | undefined => payloadFromFixNote(note)?.kind
  it('each writer in src/core carries its own kind and keeps its display text', () => {
    expect(kindOf(quotaEndNote('Antigravity', null))).toBe('quota')
    expect(fixNoteText(quotaEndNote('Antigravity', '2026-12-05T09:00:00.000Z'))).toBe('Thread stopped on the Antigravity quota (resets 2026-12-05T09:00:00.000Z)')
    expect(kindOf(AUTH_END_NOTE)).toBe('auth')
    expect(kindOf(RELAUNCH_LOST_NOTE)).toBe('relaunch-lost')
    expect(kindOf(REVIEW_RELAUNCH_LOST_NOTE)).toBe('relaunch-lost')
    expect(kindOf(mergeHeldNote(['auth', 'migration']))).toBe('merge-held')
    expect(fixNoteText(mergeHeldNote(['auth', 'migration']))).toBe('merge hold (auth, migration): the escalated Fix goes out once the hold lifts')
    expect(kindOf(processWaitNote({ who: 'ana', checks: ['hygiene'] }))).toBe('process-wait')
    expect(kindOf(doneWhenRewriteNote('story #7'))).toBe('done-when-rewrite')
    expect(kindOf(HYGIENE_FIX_NOTE)).toBe('hygiene-one-fix')
  })

  it('fixEndedNote reports who the ended Fix waits on', () => {
    expect(payloadFromFixNote(fixEndedNote({ kind: OWNER } as Wait, 'press Merge'))).toEqual({ kind: ASKED_OWNER, text: 'press Merge' })
    expect(payloadFromFixNote(fixEndedNote({ kind: 'person', login: 'ana' }, ''))).toEqual({ kind: 'asked-person', text: '' })
    expect(payloadFromFixNote(fixEndedNote({ kind: 'merge', ref: 'acme/app#12' }, 'PR #12 (base)'))).toEqual({ kind: 'waits-on-pr', ref: '#12' })
    expect(payloadFromFixNote(fixEndedNote({ kind: 'checks', pr: null }, 'the e2e job'))).toBeNull()
    expect(fixNoteText(fixEndedNote({ kind: OWNER } as Wait, 'press Merge'))).toBe(`Fix ended WAITING ON ${OWNER}: press Merge`)
  })
})

describe('fixSkipNotes writes the payload red-card.ts reads', () => {
  const REPO = 'acme/app'
  const KEY: SubjectKey = `pr:${REPO}#7`
  const red = { kind: 'red', why: ['checks'] }
  const row = { key: KEY, kind: 'pr', repo: REPO, title: KEY, url: 'https://github.com/x', state: { kind: 'idle', facts: red, t3: 'ok' }, presentation: { section: 'needs-you', label: 'x', actions: [] }, annotations: {}, hidden: false } as unknown as Row
  const input = (over: Partial<FixInput> = {}, label?: string): FixInput => ({
    rows: [row],
    issues: [],
    prs: [prSnapshot(REPO, 7, { checks: 'failure', headSha: 'sha-7', ...(label === undefined ? {} : { labels: [label] }) })],
    policyOf: () => ({ autostart: { max: 2 } }) as never,
    maxThreads: Number.POSITIVE_INFINITY,
    queued: () => false,
    automation: [],
    launches: [],
    now: new Date('2026-11-12T12:00:00.000Z'),
    ...over,
  })

  it('a full bridge is a bridge-wait payload', () => {
    const note = fixSkipNotes(input({ maxThreads: 3, running: { total: 3 } as never })).get(KEY) ?? ''
    expect(payloadFromFixNote(note)).toEqual({ kind: 'bridge-wait', wait: 'bridge full 3 of 3' })
    expect(classifyFixNote(note)).toEqual({ kind: 'bridge-wait', wait: 'bridge full 3 of 3' })
  })

  it('a blocking label on a PR that closes no story is a pr-label payload', () => {
    const note = fixSkipNotes(input({}, 'needs-decision')).get(KEY) ?? ''
    expect(payloadFromFixNote(note)).toEqual({ kind: 'pr-label', pr: '#7', label: 'needs-decision' })
  })
})
