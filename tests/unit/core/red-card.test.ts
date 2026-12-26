// docketship#3214: one table of Fix note texts and the class each reads as.
import { describe, expect, it } from 'vitest'
import { classifyFixNote, fixCapSpent, redDecision, waitingOnBridge, waitingOnPr, waitingOnProcess, type FixNoteClass } from '../../../src/core/red-card.js'
import { fixSkipNeedsPerson } from '../../../src/core/fix-skip-note.js'
import { isClaudeAuthError } from '../../../src/core/auth-error.js'
import { providerQuotaOf } from '../../../src/core/quota-error.js'
import { touchpointCounts } from '../../../src/core/touchpoints.js'
import type { Presentation, RowState } from '../../../src/core/model.js'
import { cardContractProblems } from '../../../src/core/card-contract.js'
import { buildPageRows } from '../../../packages/hub/src/rows/page-rows.js'
import { prSnapshot, rowFeed } from '../../helpers/row-feed.js'

describe('classifyFixNote', () => {
  const table: Array<[string | null, FixNoteClass]> = [
    ['story #652 held', { kind: 'story-wait', story: '#652', state: 'held' }],
    ['story #959 needs-decision', { kind: 'story-wait', story: '#959', state: 'needs-decision' }],
    ['story #12 blocked', { kind: 'story-wait', story: '#12', state: 'blocked' }],
    // docketship#5439: a thread that ended `errored` on a provider quota message.
    ['Thread stopped on the Antigravity quota (reset time not reported)', { kind: 'quota', provider: 'Antigravity' }],
    ['Thread stopped on the Antigravity quota (resets 2026-12-05T09:00:00.000Z)', { kind: 'quota', provider: 'Antigravity', resetAt: '2026-12-05T09:00:00.000Z' }],
    // docketship#5521: a thread that ended `errored` on a Claude authentication message.
    ["Thread stopped: Claude could not sign in (run `claude auth login` on the thread's machine)", { kind: 'auth' }],
    ['story o/r#12 needs James', { kind: 'story-wait', story: 'o/r#12', state: 'needs James' }],
    ['story #1725 held: its hour budget ran out (196.5 of 72 hours)', { kind: 'story-wait', story: '#1725', state: 'held', reason: 'its hour budget ran out (196.5 of 72 hours)' }],
    ['story #12 not read yet', { kind: 'other', note: 'story #12 not read yet' }],
    ['3 Fix launches spent', { kind: 'spent', runs: 3 }],
    ['3 conflict-only Fix launches in a row', { kind: 'spent', runs: 3 }],
    ['Fix thread failed: Claude could not authenticate', { kind: 'launch-fault', note: 'Fix thread failed: Claude could not authenticate', cause: 'auth' }],
    ['Fix thread is not listed in T3', { kind: 'launch-fault', note: 'Fix thread is not listed in T3', cause: 'not-listed' }],
    ['checks rerun failed to start', { kind: 'launch-fault', note: 'checks rerun failed to start', cause: 'rerun-not-started' }],
    ['Fix ended WAITING ON james: press Merge on PR #40', { kind: 'asked-james', text: 'press Merge on PR #40' }],
    // docketship#4983: prediction#2100's note on 2026-11-30.
    ['Fix ended WAITING ON person: answers to Q1 to Q4 on PR 2100, then a human adds `domain-reviewed` to #2086', { kind: 'asked-person', text: 'answers to Q1 to Q4 on PR 2100, then a human adds `domain-reviewed` to #2086' }],
    ['Fix ended WAITING ON person', { kind: 'asked-person', text: '' }],
    // docketship#4324: a checks wait keeps its own reading.
    ['Fix ended WAITING ON checks: the e2e job', { kind: 'other', note: 'Fix ended WAITING ON checks: the e2e job' }],
    ['Fix ended WAITING ON merge: PR #1864 (base)', { kind: 'waits-on-pr', ref: '#1864' }],
    ['Fix ended WAITING ON merge', { kind: 'waits-on-pr', ref: null }],
    ['stacked on an open PR', { kind: 'waits-on-pr', ref: null }],
    ['PR #9 needs-decision', { kind: 'pr-label', pr: '#9', label: 'needs-decision' }],
    ['PR #9 ready-for-human', { kind: 'pr-label', pr: '#9', label: 'ready-for-human' }],
    ['PR #9 standing', { kind: 'pr-label', pr: '#9', label: 'standing' }],
    ['PR #9 merged', { kind: 'other', note: 'PR #9 merged' }],
    ['Fix settled with no push', { kind: 'no-push', note: 'Fix settled with no push' }],
    ['Fix retried on new base, no push', { kind: 'no-push', note: 'Fix retried on new base, no push' }],
    ['checks rerun once, still red', { kind: 'no-push', note: 'checks rerun once, still red' }],
    // docketship#3260: the escalated Fix ended too (docketship#3835), so no Fix launches again on this head sha.
    ['Fix attempts: Fix settled with no push; Fix relaunched, no push; Fix thread is not listed in T3', { kind: 'attempts-spent', note: 'Fix attempts: Fix settled with no push; Fix relaunched, no push; Fix thread is not listed in T3' }],
    ['bridge full 3 of 3', { kind: 'bridge-wait', wait: 'bridge full 3 of 3' }],
    ['autostart hourly budget spent', { kind: 'bridge-wait', wait: 'autostart hourly budget spent' }],
    ['waiting on an overlapping auto-merge', { kind: 'bridge-wait', wait: 'waiting on an overlapping auto-merge' }],
    ['autostart off for this repo', { kind: 'other', note: 'autostart off for this repo' }],
    [null, { kind: 'other', note: null }],
    ['', { kind: 'other', note: null }],
  ]
  it.each(table)('reads %j', (note, expected) => {
    expect(classifyFixNote(note)).toEqual(expected)
  })
})

describe('docketship#4679: an exhausted PR that will get one more Fix', () => {
  const NOTE = '3 Fix launches spent; one more once develop moves past 0123456'
  const p = { section: 'needs-you', need: 'fix', primary: 'fix', label: 'Red: checks failing', actions: [{ op: 'fix' }, { op: 'close-pr' }] } as unknown as Presentation

  it('reads the note as spent, with the base tip it waits on', () => {
    expect(classifyFixNote(NOTE)).toEqual({ kind: 'spent', runs: 3, retry: { branch: 'develop', base: '0123456' } })
    expect(classifyFixNote('3 conflict-only Fix launches in a row; one more once release/v2 moves past abcdef0')).toEqual({ kind: 'spent', runs: 3, retry: { branch: 'release/v2', base: 'abcdef0' } })
  })

  it('names that base tip on the needs-you card, and says the Fix starts on its own', () => {
    const d = redDecision(p, NOTE, [{ name: 'test' }])
    expect(d.question).toBe('Fix ran 3 times, and test still fails. Run a Fix by hand, or close the PR?')
    expect(d.why).toBe('One more Fix starts on its own once develop moves past commit 0123456. Run Fix by hand starts one now; Close PR drops the change; Discuss in T3 talks it through first.')
    expect(d.options.map((o) => [o.op, o.outcome])[0]).toEqual(['fix', 'one more Fix thread starts on this PR now, without waiting for develop to move'])
  })

  it('still counts as a spent cap that the row waits on a person for', () => {
    expect(fixCapSpent(NOTE)).toBe(true)
    expect(fixSkipNeedsPerson(NOTE)).toBe(true)
  })
})

// docketship#4983: a Fix that ended waiting on a person names that step on the card, and the card stays served.
describe('the page card of a red PR whose Fix waits on a person', () => {
  const STEP = 'answers to Q1 to Q4 on PR 2100, then a human adds `domain-reviewed` to #2086'
  const KEY = 'pr:acme/widgets#2100'
  const build = (note: string) => {
    const pr = prSnapshot('acme/widgets', 2100, { title: 'feat: solver', checks: 'failure', failingChecks: [{ name: 'test (unit)', signature: 'failure' }] })
    const feed = rowFeed({ prs: [pr] })
    const sources = feed.pageRows.sources()
    if (sources === null) throw new Error('no sources')
    const rows = buildPageRows({
      rows: feed.pageRows.rows(), github: sources.github, project: () => '', threadUrlFor: () => null, laggingRepos: new Set(), now: sources.at,
      fixNoteFor: (key) => (key === KEY ? note : null),
    })
    const row = rows.find((r) => r.key === KEY)
    if (row === undefined) throw new Error('no PR row')
    return row.presentation
  }

  // `#2086` has no row, so a question that named it would move the card to waiting (docketship#3795).
  it('stays in needs-you, asks for the person step with its refs left out, and quotes the whole step in the why', () => {
    const p = build(`Fix ended WAITING ON person: ${STEP}`)
    expect(p).toMatchObject({ section: 'needs-you', need: 'fix' })
    // The expanded row draws the label (src/page/components/row.tsx), so it names the step too.
    expect(p.label).toBe(`Red, Fix waits on a person: ${STEP}`)
    expect(p.decision?.question).toBe('Waits on a person: answers to Q1 to Q4 on a PR, then a human adds `domain-reviewed` to a linked item')
    expect(p.decision?.why).toBe(`The Fix ended waiting on a person, and a Fix thread cannot take that step. The step it named: ${STEP}`)
    expect(`${p.label} ${p.decision?.question} ${p.decision?.why}`).not.toContain('checks failing')
    expect(p.decision?.options.map((o) => o.op)).toEqual(expect.arrayContaining(['fix', 'close-pr']))
    expect(p.decision?.pick).toBeUndefined()
    expect(cardContractProblems(p.decision!, p.actions)).toEqual([])
  })

  it.each([
    ['approval on PR #2086', 'Waits on a person: approval on a PR'],
    ['a merge of acme/other#12', 'Waits on a person: a merge of acme/other#12'],
  ])('words the refs in %j', (step, question) => {
    expect(build(`Fix ended WAITING ON person: ${step}`).decision?.question).toBe(question)
  })

  it('says so when the note names no step', () => {
    const p = build('Fix ended WAITING ON person')
    expect(p.label).toBe('Red, Fix waits on a person: the Fix named no step')
    expect(p.decision?.question).toBe('Waits on a person: the Fix named no step')
    expect(p.decision?.why).toBe('The Fix ended waiting on a person, and a Fix thread cannot take that step.')
  })

  it('does not read as a spent Fix cap', () => {
    expect(fixCapSpent(`Fix ended WAITING ON person: ${STEP}`)).toBe(false)
  })
})

describe('waitingOnPr', () => {
  const state = { kind: 'idle', facts: { kind: 'red', why: ['checks'], stackedOn: 7 }, t3: 'ok' } as unknown as RowState
  const p = { section: 'needs-you', need: 'fix', primary: 'fix', label: 'Red: checks failing', actions: [{ op: 'fix' }, { op: 'open-pr' }], decision: { question: 'q', why: 'w', options: [] } } as unknown as Presentation
  it('moves a stacked row to waiting, names the base PR, and drops need and decision', () => {
    const w = waitingOnPr(p, state, 'stacked on an open PR')
    expect(w).toMatchObject({ section: 'waiting', primary: 'open-pr', label: 'Red, waits on PR #7 to merge: checks failing' })
    expect(w).not.toHaveProperty('need')
    expect(w).not.toHaveProperty('decision')
  })
  it('names the PR from a WAITING ON merge note', () => {
    expect(waitingOnPr(p, state, 'Fix ended WAITING ON merge: PR #1864 first')?.label).toBe('Red, waits on PR #1864 to merge: checks failing')
  })
  it('leaves any other note, and any non-red row, alone', () => {
    expect(waitingOnPr(p, state, 'story #1 held')).toBeNull()
    expect(waitingOnPr(p, { kind: 'idle', facts: { kind: 'draft' }, t3: 'ok' } as unknown as RowState, 'stacked on an open PR')).toBeNull()
  })
})

describe('redDecision on a PR whose own label holds its Fix', () => {
  const p = { section: 'needs-you', need: 'fix', primary: 'fix', label: 'Red: checks failing', actions: [{ op: 'fix' }, { op: 'close-pr' }, { op: 'open-pr' }] } as unknown as Presentation
  it('asks to clear the label and offers Open PR with no Fix', () => {
    const d = redDecision(p, 'PR #9 needs-decision')
    expect(d.question).toBe('Clear the needs-decision label on PR #9 first; its Fix waits on it')
    expect(d.options.map((o) => o.op)).toEqual(['open-pr'])
    expect(d.options.map((o) => o.op)).not.toContain('fix')
  })
})

// docketship#342: the new-PR wait note keeps the card words it had as prose, so the card text does not change when the note carries a typed kind.
describe('redDecision on a PR inside the new-PR wait', () => {
  const p = { section: 'needs-you', need: 'fix', primary: 'fix', label: 'Red: checks failing', actions: [{ op: 'fix' }, { op: 'close-pr' }] } as unknown as Presentation
  const prose = 'this PR opened minutes ago; its author thread may not have linked it yet'
  it('reads the note to the owner, for the prose note and the marked one', () => {
    for (const note of [prose, `${prose} <!-- docketship:fix-note {"kind":"new-pr-wait"} -->`]) {
      const d = redDecision(p, note)
      expect(d.question).toBe('Red: checks failing. Fix again?')
      expect(d.why).toBe(`The Fix note reads: ${prose}.`)
      expect(d.options.map((o) => o.op)).toEqual(['fix', 'close-pr'])
    }
  })
})

// docketship#3260: a row whose three Fix attempts all ended gets the spent-Fix card, since automation launches no more on that head sha.
describe('redDecision on a PR whose three Fix attempts ended', () => {
  const p = { section: 'needs-you', need: 'fix', primary: 'fix', label: 'Red: checks failing', actions: [{ op: 'fix' }, { op: 'close-pr' }] } as unknown as Presentation
  it('offers Run Fix by hand and Close PR, with no pick', () => {
    const d = redDecision(p, 'Fix attempts: Fix settled with no push; Fix relaunched, no push; Escalated Fix settled with no push')
    expect(d.question).toMatch(/^Three Fix attempts ended with no push, and /)
    expect(d.options.map((o) => o.label)).toEqual(['Run Fix by hand', expect.any(String)])
    expect(d.pick).toBeUndefined()
  })
})

// docketship#3217: a red row whose Fix waits only on the bridge's caps leaves needs-you, since the Fix starts without James.
describe('waitingOnBridge', () => {
  const state = { kind: 'idle', facts: { kind: 'red', why: ['checks'] }, t3: 'ok' } as unknown as RowState
  const p = { section: 'needs-you', need: 'fix', primary: 'fix', label: 'Red: checks failing', actions: [{ op: 'fix' }, { op: 'open-pr' }], decision: { question: 'q', why: 'w', options: [] } } as unknown as Presentation
  it.each([
    ['bridge full 3 of 3', 'Red, Fix waits for a free bridge slot (bridge full 3 of 3): checks failing'],
    ['autostart hourly budget spent', 'Red, Fix waits for the hourly autostart budget: checks failing'],
    ['waiting on an overlapping auto-merge', 'Red, Fix waits for an overlapping auto-merge: checks failing'],
  ])('moves a row with the note %j to waiting, drops need and decision, and labels the wait', (note, label) => {
    const w = waitingOnBridge(p, state, note)
    expect(w).toMatchObject({ section: 'waiting', primary: 'open-pr', label })
    expect(w).not.toHaveProperty('need')
    expect(w).not.toHaveProperty('decision')
  })
  it('leaves autostart off, any other note, and any non-red row alone', () => {
    expect(waitingOnBridge(p, state, 'autostart off for this repo')).toBeNull()
    expect(waitingOnBridge(p, state, '3 Fix launches spent')).toBeNull()
    expect(waitingOnBridge(p, state, null)).toBeNull()
    expect(waitingOnBridge(p, { kind: 'idle', facts: { kind: 'draft' }, t3: 'ok' } as unknown as RowState, 'bridge full 3 of 3')).toBeNull()
  })
})

describe('redDecision on a PR whose closing story is held', () => {
  const p = { section: 'needs-you', need: 'fix', primary: 'fix', label: 'Red: checks failing', actions: [{ op: 'fix' }, { op: 'close-pr' }, { op: 'open-issue' }] } as unknown as Presentation
  it('names the budget park, puts a Fix option first and picks it', () => {
    const d = redDecision(p, 'story #1725 held: its hour budget ran out (196.5 of 72 hours)')
    expect(d.question).toBe("Story #1725 is parked, so this PR's Fix waits")
    expect(d.why).toContain('Story #1725 is parked: its hour budget ran out (196.5 of 72 hours).')
    expect(d.options.map((o) => o.op)).toEqual(['fix', 'open-issue', 'close-pr'])
    expect(d.options[0]).toMatchObject({ label: 'Grant a new budget and start the Fix', outcome: 'the story gets a new budget window and a Fix thread starts on this PR' })
    expect(d.options[1]).toMatchObject({ label: 'Open story', outcome: 'opens story #1725 on GitHub' })
    expect(d.pick).toBe('fix')
  })
  it('words a held story with no park reason plainly and offers Start the Fix', () => {
    const d = redDecision(p, 'story #652 held')
    expect(d.question).toBe("Story #652 is held, so this PR's Fix waits")
    expect(d.options[0]).toMatchObject({ op: 'fix', label: 'Start the Fix' })
  })
  it('leaves out the Fix option when the row does not offer fix', () => {
    const d = redDecision({ ...p, actions: [{ op: 'close-pr' }, { op: 'open-issue' }] } as unknown as Presentation, 'story #652 held')
    expect(d.options.map((o) => o.op)).toEqual(['open-issue', 'close-pr'])
    expect(d.pick).toBeUndefined()
  })
})

// docketship#3791: a red card offers only ops its row carries, and a Fix that could not start names the cause in plain words.
describe('redDecision options against the row actions', () => {
  const p = { section: 'needs-you', need: 'fix', primary: 'fix', label: 'Red: checks failing', actions: [{ op: 'fix' }, { op: 'open-pr' }] } as unknown as Presentation
  it('drops Close PR when the row carries no close-pr action', () => {
    expect(redDecision(p, '3 Fix launches spent').options.map((o) => o.op)).toEqual(['fix'])
    expect(redDecision(p, 'Fix thread is not listed in T3').options.map((o) => o.op)).toEqual(['fix'])
  })
})

// docketship#5521: a thread that ended on a Claude authentication error leaves the row waiting on a sign-in only the owner can run.
describe('redDecision when the last thread ended on a Claude authentication error', () => {
  const p = { section: 'needs-you', need: 'fix', primary: 'fix', label: 'Red: checks failing', actions: [{ op: 'fix' }, { op: 'close-pr' }, { op: 'open-pr' }] } as unknown as Presentation
  it('names the sign-in failure and the login step, and offers a hand-run Fix or Close PR', () => {
    const d = redDecision(p, "Thread stopped: Claude could not sign in (run `claude auth login` on the thread's machine)")
    expect(d.question).toContain('Claude could not sign in')
    expect(d.why).toContain('claude auth login')
    expect(d.options.map((o) => o.op)).toEqual(['fix', 'close-pr'])
  })
})

describe('redDecision when the Fix could not start', () => {
  const p = { section: 'needs-you', need: 'fix', primary: 'fix', label: 'Red: checks failing', actions: [{ op: 'fix' }, { op: 'close-pr' }, { op: 'open-pr' }] } as unknown as Presentation
  it.each([
    ['checks rerun failed to start', "Fix could not start: the rerun of the PR's checks did not start"],
    ['Fix thread failed: This thread\'s workspace folder no longer exists or is not a directory: /home/x/wt/a', "Fix could not start: the thread's workspace folder is gone"],
    ['Fix thread is not listed in T3', 'Fix could not start: T3 does not list the Fix thread'],
    ['Fix thread failed: Claude could not authenticate', 'Fix could not start: Claude could not sign in'],
  ])('names the cause of %j', (note, question) => {
    expect(redDecision(p, note).question).toBe(question)
  })
  it('says a generic sentence for an unknown note, with no raw text or path', () => {
    const d = redDecision(p, 'Fix thread failed: boom at /home/x/secret/file.ts:12')
    expect(d.question).toBe('Fix could not start: the Fix thread failed to launch for a reason the hub does not know')
    expect(`${d.question} ${d.why}`).not.toMatch(/boom|\/home|Fix thread failed:/)
  })
})

// reqts/fix-skips-process-checks.md: a red row whose failing checks wait on a person reads as a wait on that reviewer.
describe('process-wait notes', () => {
  const state = { kind: 'idle', facts: { kind: 'red', why: ['checks'] }, t3: 'ok' } as unknown as RowState
  const p = { section: 'needs-you', need: 'fix', primary: 'fix', label: 'Red: checks failing', actions: [{ op: 'fix' }, { op: 'open-pr' }], decision: { question: 'q', why: 'w', options: [] } } as unknown as Presentation
  it('classifies the note with its reviewer and checks', () => {
    expect(classifyFixNote('process checks wait on kiya-Rah: hygiene, moscow-review')).toEqual({ kind: 'process-wait', who: 'kiya-Rah', checks: ['hygiene', 'moscow-review'] })
    expect(classifyFixNote('process checks wait on a reviewer: gate, hygiene')).toEqual({ kind: 'process-wait', who: 'a reviewer', checks: ['gate', 'hygiene'] })
  })
  it('moves the row to waiting, names the human step per check, and drops need and decision', () => {
    const w = waitingOnProcess(p, state, 'process checks wait on kiya-Rah: hygiene, moscow-review')
    expect(w).toMatchObject({ section: 'waiting', primary: 'open-pr' })
    expect(w?.label).toBe('Waiting on kiya-Rah: add the domain-reviewed label (hygiene); post a MoSCoW review for the current head (moscow-review)')
    expect(w).not.toHaveProperty('need')
    expect(w).not.toHaveProperty('decision')
  })
  it('names a configured check it has no step for by its own name', () => {
    expect(waitingOnProcess(p, state, 'process checks wait on a reviewer: lint-docs')?.label).toBe('Waiting on a reviewer: clear lint-docs')
  })
  it('counts as an external-reviewer wait, not fix-exhausted', () => {
    const w = waitingOnProcess(p, state, 'process checks wait on kiya-Rah: hygiene')!
    const counts = touchpointCounts([{ key: 'pr:acme/app#7', kind: 'pr', repo: 'acme/app', labels: [], closes: [], presentation: w }], new Set(['pr:acme/app#7']))
    expect(counts['acme/app']?.classes).toMatchObject({ 'external-reviewer': 1 })
    expect(counts['acme/app']?.classes['fix-exhausted']).toBeUndefined()
  })
  // docketship#4303: the hub's review launch passes admission only when the row lists `review`.
  it('lists review on a row whose checks include moscow-review, and not on any other process-wait row', () => {
    expect(waitingOnProcess(p, state, 'process checks wait on kiya-Rah: hygiene, moscow-review')?.actions.map((a) => a.op)).toEqual(['fix', 'open-pr', 'review'])
    expect(waitingOnProcess(p, state, 'process checks wait on kiya-Rah: MoSCoW-Review')?.actions.map((a) => a.op)).toContain('review')
    expect(waitingOnProcess(p, state, 'process checks wait on kiya-Rah: hygiene')?.actions.map((a) => a.op)).toEqual(['fix', 'open-pr'])
  })
  it('leaves any other note and any non-red row alone', () => {
    expect(waitingOnProcess(p, state, '3 Fix launches spent')).toBeNull()
    expect(waitingOnProcess(p, { kind: 'idle', facts: { kind: 'draft' }, t3: 'ok' } as unknown as RowState, 'process checks wait on a reviewer: hygiene')).toBeNull()
  })
})

describe('docketship#4330: a head waiting for the hub to rerun its cancelled run', () => {
  it('classifies the note as a bridge wait, so the row leaves needs-you', () => {
    expect(classifyFixNote('cancelled run awaits a rerun: comment-present')).toEqual({ kind: 'bridge-wait', wait: 'cancelled run awaits a rerun: comment-present' })
  })
})

// docketship#4328: a done-when with only unrunnable items needs the story's Done-when rewritten; no Fix is offered.
describe('done-when-rewrite notes', () => {
  const p = { section: 'needs-you', need: 'fix', primary: 'fix', label: 'Red: checks failing', actions: [{ op: 'fix' }, { op: 'close-pr' }, { op: 'open-pr' }, { op: 'open-issue' }] } as unknown as Presentation
  it('classifies the note with the story it names, or the PR when it closes no story', () => {
    expect(classifyFixNote("story #2261's Done-when has only unrunnable items: it needs the rewrite")).toEqual({ kind: 'done-when-rewrite', subject: 'story #2261' })
    expect(classifyFixNote("story o/r#2261's Done-when has only unrunnable items: it needs the rewrite")).toEqual({ kind: 'done-when-rewrite', subject: 'story o/r#2261' })
    expect(classifyFixNote("PR #7's Done-when has only unrunnable items: it needs the rewrite")).toEqual({ kind: 'done-when-rewrite', subject: 'PR #7' })
  })
  it('asks for the rewrite and offers the story and Close PR, never Fix', () => {
    const d = redDecision(p, "story #2261's Done-when has only unrunnable items: it needs the rewrite")
    expect(d.question).toBe('Rewrite the Done-when of story #2261: its unrunnable items keep the check red')
    expect(d.options.map((o) => o.op)).toEqual(['open-issue', 'close-pr'])
    // docketship#4327: a timeout and an uninstalled checkout read unrunnable too. docketship#4835: so does a journey that did not run.
    expect(d.why).toContain('(no command, a value that exists only after the merge, a timeout, a checkout with nothing installed, or a journey that did not run)')
  })
})

// docketship#5439: the provider quota message the hub reads off an `errored` run.
describe('providerQuotaOf', () => {
  it('reads the Antigravity message and its optional reset', () => {
    expect(providerQuotaOf('You have reached your Antigravity quota for this period.')).toEqual({ provider: 'Antigravity', resetAt: null })
    expect(providerQuotaOf('You have reached your Antigravity quota for this period. Quota resets 2026-11-30T09:00:00Z.')).toEqual({ provider: 'Antigravity', resetAt: '2026-11-30T09:00:00Z' })
  })

  it('reads no quota in a message that is not a provider quota message', () => {
    expect(providerQuotaOf('Provider returned 500: internal error')).toBeNull()
    expect(providerQuotaOf('You have hit your weekly limit')).toBeNull()
  })
})

// docketship#5521: the Claude authentication message the hub reads off an `errored` run.
describe('isClaudeAuthError', () => {
  it('reads the message T3 serves when Claude is signed out', () => {
    expect(isClaudeAuthError("Claude could not authenticate. For subscription login, run `claude auth login` on this environment's machine, then retry.")).toBe(true)
  })

  it('reads no authentication error in a quota message or an unrelated failure', () => {
    expect(isClaudeAuthError('You have reached your Antigravity quota for this period.')).toBe(false)
    expect(isClaudeAuthError('Provider returned 500: internal error')).toBe(false)
  })
})

describe('stale idle red PRs leave needs-you after 7 quiet days', () => {
  const buildAt = (checksAt: string, nowIso: string) => {
    const pr = prSnapshot('acme/widgets', 2075, { title: 'feat: old red PR', checks: 'failure', failingChecks: [{ name: 'test', signature: 'failure' }], createdAt: checksAt, checksAt })
    const feed = rowFeed({ prs: [pr] })
    const sources = feed.pageRows.sources()
    if (sources === null) throw new Error('no sources')
    const rows = buildPageRows({
      rows: feed.pageRows.rows(),
      github: sources.github,
      project: () => '',
      threadUrlFor: () => null,
      laggingRepos: new Set(),
      now: new Date(nowIso),
    })
    const row = rows.find((r) => r.key === 'pr:acme/widgets#2075')
    if (row === undefined) throw new Error('no row')
    return row
  }

  it('moves an idle red PR untouched for 7 or more days to waiting, keeping fix and close-pr actions', () => {
    const row = buildAt('2026-12-10T00:00:00Z', '2026-12-26T12:00:00Z')
    expect(row.presentation.section).toBe('waiting')
    expect(row.presentation.need).toBeUndefined()
    expect(row.presentation.decision).toBeUndefined()
    expect(row.presentation.primary).toBe('open-pr')
    expect(row.presentation.label).toBe('Stale red (16d quiet): checks failing')
    expect(row.presentation.actions.map((a) => a.op)).toEqual(expect.arrayContaining(['fix', 'close-pr', 'open-pr']))
  })

  it('keeps an idle red PR quiet for fewer than 7 days in needs-you', () => {
    const row = buildAt('2026-12-22T00:00:00Z', '2026-12-26T12:00:00Z')
    expect(row.presentation.section).toBe('needs-you')
    expect(row.presentation.need).toBe('fix')
  })
})
