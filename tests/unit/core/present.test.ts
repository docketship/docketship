// Row lifecycle (reqts/row-lifecycle.md §3.3, §4): present() maps a RowState to a section, label and action list.
import { describe, expect, it } from 'vitest'
import { present, staleDoneClaim, FACTS_TABLE, WORK_TABLE } from '../../../src/core/present.js'
import {
  DEFAULT_REPO_POLICY, SECTIONS,
  type BusyWork, type Ending, type Facts, type PresentAnnotations, type PrRef, type RowState, type SourceProblem, type SubjectKind,
} from '../../../src/core/model.js'
import { busyCases, idleCases } from '../../fixtures/row-states.js'

const none: PresentAnnotations = { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false }
const ann = (over: Partial<PresentAnnotations> = {}): PresentAnnotations => ({ ...none, ...over })
const thread = { threadId: 'dk.abc.1' }
const titled = (title: string) => ({ kind: 'story' as const, decision: { title } })
const launch = { threadId: 'dk.abc.1', kind: 'start' as const }
const pr: PrRef = { repo: 'o/r', number: 7, url: 'https://github.com/o/r/pull/7' }

const idle = (facts: Facts, t3: 'ok' | 'unknown' = 'ok'): RowState => ({ kind: 'idle', facts, t3 })
const busy = (work: BusyWork, facts: Facts = { kind: 'ready' }): RowState => ({ kind: 'busy', work, facts })
const run = (state: RowState, annotations = none, kind: SubjectKind = 'story', openChildren?: number) =>
  present(state, annotations, DEFAULT_REPO_POLICY, openChildren === undefined ? { kind } : { kind, openChildren })
const ops = (state: RowState, annotations = none, kind: SubjectKind = 'story') => run(state, annotations, kind).actions.map((a) => a.op)

const ended = (ending: Ending, draining = false, unseen = false): BusyWork => ({ kind: 'ended', thread, ending, draining, ...(unseen ? { unseen: true as const } : {}) })

// reqts/row-lifecycle.md §5.2: step 4 median 6.9 s, step 5 median 0.3 s, T3 listing median 2.0 s after step 5.
const STARTING_UNLISTED_EXPECT = 'worktree median 6.9 s, thread 0.3 s, then T3 listing median 2.0 s'

describe('Work table (busy rows)', () => {
  it('the unlisted Starting expectation quotes the §5.2 medians, not "under 1 s"', () => {
    const expectText = WORK_TABLE['starting-unlisted'].expect
    expect(expectText).toBe(STARTING_UNLISTED_EXPECT)
    expect(expectText).not.toContain('under 1 s')
  })

  it('starting, not yet listed, on the worktree step', () => {
    const p = run(busy({ kind: 'starting', launch, listed: false, step: 'worktree', since: 't' }))
    expect(p).toMatchObject({ section: 'running', label: 'Starting: worktree', expect: STARTING_UNLISTED_EXPECT, actions: [{ op: 'open-issue' }] })
  })

  it('starting, not yet listed, on the thread step', () => {
    const p = run(busy({ kind: 'starting', launch, listed: false, step: 'thread', since: 't' }))
    expect(p).toMatchObject({ section: 'running', label: 'Starting: thread', expect: STARTING_UNLISTED_EXPECT, actions: [{ op: 'open-issue' }] })
  })

  it('starting, listed', () => {
    const state = busy({ kind: 'starting', launch, listed: true, since: 't' })
    expect(run(state)).toMatchObject({ section: 'running', label: 'Starting: first reply', expect: 'first reply: median 40 s, 9 in 10 within 2.5 min' })
    expect(ops(state)).toEqual(['open', 'reply', 'stop', 'open-issue'])
  })

  it('working', () => {
    const state = busy({ kind: 'working', thread, lastActivityAt: 't' })
    expect(run(state)).toMatchObject({ section: 'running', label: 'Working' })
    expect(ops(state)).toEqual(['open', 'reply', 'stop', 'open-issue'])
  })

  it('delegating names the subagent count', () => {
    const state = busy({ kind: 'delegating', thread, children: 3, lastActivityAt: 't' })
    expect(run(state)).toMatchObject({ section: 'running', label: 'Waiting on 3 subagents' })
    expect(ops(state)).toEqual(['open', 'reply', 'stop', 'open-issue'])
    expect(run(busy({ kind: 'delegating', thread, children: 1, lastActivityAt: 't' })).label).toBe('Waiting on 1 subagent')
  })

  it('asking', () => {
    const state = busy({ kind: 'asking', thread, question: 'which db?' })
    expect(run(state)).toMatchObject({ section: 'needs-you', need: 'answer', label: 'Asking: which db?' })
    expect(ops(state)).toEqual(['open', 'reply', 'stop', 'discuss', 'open-issue'])
  })

  it('ended: claims-done', () => {
    const state = busy(ended({ kind: 'claims-done' }))
    expect(run(state)).toMatchObject({ section: 'needs-you', need: 'review', label: 'Says done' })
    expect(ops(state)).toEqual(['open', 'reply', 'settle', 'discuss', 'open-issue'])
  })

  it('ended on a closed story nobody has opened: Done, not yet seen with Open and Dismiss (#550)', () => {
    const state = busy(ended({ kind: 'claims-done' }, false, true), { kind: 'closed', how: 'done', reviewItems: [] })
    expect(run(state)).toMatchObject({ section: 'needs-you', need: 'review', label: 'Done, not yet seen' })
    expect(ops(state)).toEqual(['dismiss', 'open', 'reply', 'discuss', 'open-issue'])
  })

  it('goalMissed does not turn a closed story\'s Done, not yet seen row into No GOAL line (#677)', () => {
    const state = busy(ended({ kind: 'claims-done' }, false, true), { kind: 'closed', how: 'done', reviewItems: [] })
    expect(run(state, ann({ goalMissed: true }))).toMatchObject({ section: 'needs-you', need: 'review', label: 'Done, not yet seen', primary: 'open' })
    expect(ops(state, ann({ goalMissed: true }))).toEqual(['dismiss', 'open', 'reply', 'discuss', 'open-issue'])
  })

  it('ended on a story still open keeps its own presentation when the thread is unseen (#550)', () => {
    const state = busy(ended({ kind: 'claims-done' }, false, true))
    expect(run(state)).toMatchObject({ label: 'Says done' })
    expect(ops(state)).toEqual(['open', 'reply', 'settle', 'discuss', 'open-issue'])
  })

  it('ended: question', () => {
    const state = busy(ended({ kind: 'question', text: 'ship it?' }))
    expect(run(state)).toMatchObject({ section: 'needs-you', need: 'answer', label: 'Asked: ship it?' })
    expect(ops(state)).toEqual(['open', 'reply', 'settle', 'discuss', 'open-issue'])
  })

  it('ended: a click-started thread\'s question keeps Reply as its primary (#755)', () => {
    expect(run(busy(ended({ kind: 'question', text: 'ship it?' })))).toMatchObject({ primary: 'reply' })
  })

  it('ended: a parked question has Open issue as its primary and Reply in its menu (#755)', () => {
    const state = busy(ended({ kind: 'question', text: 'Should the cap be 3 or 5?', parked: true }))
    expect(run(state)).toMatchObject({ section: 'needs-you', need: 'answer', label: 'Asked: Should the cap be 3 or 5?', primary: 'open-issue' })
    expect(ops(state)).toEqual(['open', 'reply', 'settle', 'discuss', 'open-issue'])
  })

  describe('ended: typed waits (reqts/thread-endings.md)', () => {
    const wait = (w: Extract<Ending, { kind: 'waiting-on' }>['wait'], text: string) => busy(ended({ kind: 'waiting-on', pr: w.kind === 'checks' ? w.pr : null, text, wait: w }))

    it('CHECKS is waiting, labelled Waiting on checks', () => {
      expect(run(wait({ kind: 'checks', pr }, 'CI for #7 (monitor)'))).toMatchObject({ section: 'waiting', label: 'Waiting on checks: CI for #7 (monitor)' })
    })

    it('MERGE whose ref the story names is waiting, labelled Blocked on <ref>, settling', () => {
      expect(run(wait({ kind: 'merge', ref: '#582' }, 'the parser'))).toMatchObject({ section: 'waiting', label: 'Blocked on #582, settling' })
    })

    it('MERGE and CHILDREN on a PR row, which no settle rule settles, do not read settling (docketship#5286)', () => {
      expect(run(wait({ kind: 'merge', ref: '#582', trigger: 'close' }, 'the parser'), none, 'pr').label).toBe('Blocked on #582')
      expect(run(wait({ kind: 'children' }, ''), none, 'pr').label).toBe('Waiting on children')
    })

    it('JAMES needs an answer from James', () => {
      expect(run(wait({ kind: 'james' }, 'fix the Actions account (no billing access)'))).toMatchObject({
        section: 'needs-you', need: 'answer', label: 'James: fix the Actions account (no billing access)',
      })
    })

    it('a JAMES wait whose question breaks the 1b limits shows the finding as the row expectation (docketship#3252)', () => {
      const limit = 'the question\'s first sentence breaks the headline limits (it holds a URL): "Merge https://x.test?".'
      const p = run(busy(ended({ kind: 'waiting-on', pr: null, text: 'Merge https://x.test? Facts.', wait: { kind: 'james' }, limit })))
      expect(p).toMatchObject({ section: 'needs-you', expect: limit })
    })

    it('JAMES offers Approve for a configured label, Merge for a closing PR, and Done to resume', () => {
      const policy = { ...DEFAULT_REPO_POLICY, approvalLabels: ['domain-reviewed', 'compliance/*'] }
      const show = (text: string, facts: Facts = { kind: 'ready' }) => present(busy(ended({ kind: 'waiting-on', pr: null, text, wait: { kind: 'james' } }), facts), none, policy, { kind: 'story' })
      expect(show('add the domain-reviewed label').primary).toBe('approve')
      expect(show('add compliance/security label').primary).toBe('approve')
      expect(show('merge PR #7', { kind: 'in-review', prs: [pr] }).primary).toBe('merge')
      expect(show('Done').primary).toBe('resume')
      expect(show('fix the Actions account').label).toBe('James: fix the Actions account')
      expect(show('fix the Actions account').primary).toBe('reply')
      expect(show('remove domain-reviewed label').primary).toBe('reply')
      expect(show('merge PR #8', { kind: 'in-review', prs: [pr] }).primary).toBe('reply')
      expect(show('merge other/repo#7', { kind: 'in-review', prs: [pr] }).primary).toBe('reply')
      expect(show('merge https://github.com/o/r/pull/7', { kind: 'in-review', prs: [pr] }).primary).toBe('merge')
      expect(show('merge PR #7 after #8', { kind: 'in-review', prs: [pr] }).primary).toBe('reply')
    })

    // #979's Done-when: "a step that matches no action stays a plain text step, unchanged". The assertions above touch it
    // incidentally; this one pins it, including the two shapes jamesStep() refuses on purpose: a question, and a step with
    // no label, merge or Done word in it.
    it('a JAMES step matching no action stays plain text, with no Approve, Merge or Done', () => {
      const show = (text: string) => present(busy(ended({ kind: 'waiting-on', pr: null, text, wait: { kind: 'james' } })), none, DEFAULT_REPO_POLICY, { kind: 'story' })
      for (const text of ['pulumi up on infra/shared', 'add the domain-reviewed label?', 'create the Slack webhook in the Slack UI']) {
        const p = show(text)
        expect(p.label).toBe(`James: ${text}`)
        expect(p.primary).toBe('reply')
        expect(p.actions.map((a) => a.op)).not.toContain('approve')
        expect(p.actions.map((a) => a.op)).not.toContain('merge')
        expect(p.actions.map((a) => a.op)).not.toContain('resume')
      }
    })

    it('PERSON is waiting, labelled with the login', () => {
      expect(run(wait({ kind: 'person', login: 'kiya-rah' }, 'answers to A to E'))).toMatchObject({ section: 'waiting', label: 'Waiting on @kiya-rah: answers to A to E' })
    })

    it('UNTIL is waiting, labelled with the date', () => {
      expect(run(wait({ kind: 'until', date: '2026-10-24' }, 'week-green'))).toMatchObject({ section: 'waiting', label: 'Waiting until 2026-10-24: week-green' })
    })

    it('only CHECKS with a PR offers Open PR', () => {
      expect(ops(wait({ kind: 'merge', ref: '#582' }, 'x'))).not.toContain('open-pr')
    })
  })

  it('ended: waiting-on', () => {
    const state = busy(ended({ kind: 'waiting-on', pr, text: 'PR #7 checks', wait: { kind: 'checks', pr } }))
    expect(run(state)).toMatchObject({ section: 'waiting', label: 'Waiting on checks: PR #7 checks' })
    expect(ops(state)).toEqual(['open', 'reply', 'settle', 'open-issue', 'open-pr'])
  })

  it('ended: silent', () => {
    const state = busy(ended({ kind: 'silent' }))
    expect(run(state)).toMatchObject({ section: 'running', label: 'Ended, nudging' })
    expect(ops(state)).toEqual(['open', 'reply', 'settle', 'open-issue'])
  })

  it('ended: missing', () => {
    const state = busy(ended({ kind: 'missing' }))
    expect(run(state)).toMatchObject({ section: 'needs-you', need: 'answer', label: 'Stopped without an ending' })
    expect(ops(state)).toEqual(['start-new', 'open', 'reply', 'settle', 'discuss', 'open-issue'])
  })

  it('ended: errored, one label per status', () => {
    const labels = { failed: 'Run failed', interrupted: 'Run interrupted', cancelled: 'Run cancelled', rolled_back: 'Run rolled back' } as const
    for (const [status, label] of Object.entries(labels) as Array<[keyof typeof labels, string]>) {
      const state = busy(ended({ kind: 'errored', status }))
      expect(run(state)).toMatchObject({ section: 'needs-you', need: 'fix', label })
      expect(ops(state)).toEqual(['start-new', 'open', 'reply', 'settle', 'discuss', 'open-issue'])
    }
  })

  // #1012: the reason was on disk (RunFacts.error) while 15 rows read only "Run failed".
  it('ended: errored carries the run error in the label, on one line', () => {
    const state = busy(ended({ kind: 'errored', status: 'failed', error: "You've hit your session limit · resets 1:40pm (America/New_York)" }))
    expect(run(state)).toMatchObject({ section: 'needs-you', need: 'fix', label: "Run failed: You've hit your session limit · resets 1:40pm (America/New_York)" })
  })

  it('ended: errored takes the first non-empty line and trims a long error', () => {
    const long = `Error: spawn failed\n${'x'.repeat(200)}`
    const label = run(busy(ended({ kind: 'errored', status: 'failed', error: long }))).label
    expect(label).toBe('Run failed: Error: spawn failed')
    const trimmed = run(busy(ended({ kind: 'errored', status: 'failed', error: 'y'.repeat(200) }))).label
    expect(trimmed.length).toBe('Run failed: '.length + 120)
    expect(trimmed.endsWith('…')).toBe(true)
  })

  it('ended: errored with no error keeps the bare label', () => {
    expect(run(busy(ended({ kind: 'errored', status: 'failed', error: null }))).label).toBe('Run failed')
    expect(run(busy(ended({ kind: 'errored', status: 'failed', error: '  ' }))).label).toBe('Run failed')
  })

  it('ended: errored on a quota error presents Waiting on quota with the reset time, in Waiting, not No GOAL line', () => {
    const state = busy(ended({ kind: 'errored', status: 'failed', reason: 'quota', lane: 'openrouter', resetAt: '2026-10-26T00:00:00.000Z' }))
    expect(run(state)).toMatchObject({ section: 'waiting', label: 'Waiting on quota (resets 2026-10-26 00:00Z)' })
    expect(run(state).need).toBeUndefined()
    expect(run(state, ann({ goalMissed: true }))).toMatchObject({ section: 'waiting', label: 'Waiting on quota (resets 2026-10-26 00:00Z)' })
    expect(ops(state)).toEqual(['start-new', 'open', 'reply', 'settle', 'open-issue'])
    // Run on a quota-ended row starts a new thread on the model the selector now picks; Open would only focus the thread that ran out.
    expect(run(state).primary).toBe('start-new')
  })

  it('ended: errored on a quota error with no known reset presents Waiting on quota', () => {
    const state = busy(ended({ kind: 'errored', status: 'failed', reason: 'quota', lane: 'claude', resetAt: null }))
    expect(run(state)).toMatchObject({ section: 'waiting', label: 'Waiting on quota' })
  })

  it('ended: question-cancelled presents Question cancelled in Needs you with Resume as the primary action (docketship#822)', () => {
    const state = busy(ended({ kind: 'question-cancelled', text: 'Merge PR #502?' }))
    expect(run(state)).toMatchObject({ section: 'needs-you', need: 'answer', primary: 'resume', label: 'Question cancelled' })
    expect(ops(state)).toEqual(['resume', 'open', 'reply', 'settle', 'discuss', 'open-issue'])
  })

  it('ended: worktree-missing presents Worktree missing, with Restore and Retire', () => {
    const state = busy(ended({ kind: 'worktree-missing', path: '/r/.worktrees/gone', branch: 'story/911', checkedOutAt: null }))
    expect(run(state)).toMatchObject({ section: 'needs-you', need: 'fix', primary: 'restore', label: 'Worktree missing' })
    expect(ops(state)).toEqual(['restore', 'retire', 'open', 'reply', 'discuss', 'open-issue'])
    expect(run(state).actions.find((a) => a.op === 'restore')).toEqual({ op: 'restore' })
  })

  it('ended: worktree-missing disables Restore with a tooltip naming the path that holds the branch', () => {
    const state = busy(ended({ kind: 'worktree-missing', path: '/r/.worktrees/gone', branch: 'story/911', checkedOutAt: '/r/.worktrees/911' }))
    const restore = run(state).actions.find((a) => a.op === 'restore')
    expect(restore?.disabled).toContain('/r/.worktrees/911')
    expect(run(state).primary).toBe('retire')
    expect(run(state).actions.find((a) => a.op === 'retire')).toEqual({ op: 'retire' })
  })

  it('ended: worktree-missing with no branch disables Restore', () => {
    const state = busy(ended({ kind: 'worktree-missing', path: '/r/.worktrees/gone', branch: null, checkedOutAt: null }))
    expect(run(state).actions.find((a) => a.op === 'restore')?.disabled).toBeTruthy()
  })

  it('draining shows Settle disabled with the reason', () => {
    for (const ending of [{ kind: 'claims-done' }, { kind: 'silent' }, { kind: 'errored', status: 'failed' }] as const) {
      const settle = run(busy(ended(ending, true))).actions.find((a) => a.op === 'settle')
      expect(settle).toEqual({ op: 'settle', disabled: 'run still draining' })
    }
    const live = run(busy(ended({ kind: 'claims-done' }, false))).actions.find((a) => a.op === 'settle')
    expect(live).toEqual({ op: 'settle' })
  })

  it('stalled, both reasons', () => {
    const a = run(busy({ kind: 'stalled', thread, why: 'no-first-reply', since: 't' }))
    expect(a).toMatchObject({ section: 'needs-you', need: 'fix', label: 'Stalled: no first reply' })
    expect(a.actions.map((x) => x.op)).toEqual(['open', 'reply', 'stop', 'discuss', 'open-issue'])
    expect(run(busy({ kind: 'stalled', thread, why: 'quiet', since: 't' })).label).toBe('Stalled: quiet')
  })

  it('failed', () => {
    const state = busy({ kind: 'failed', launch, why: 'not-listed', at: 't' })
    const p = run(state)
    expect(p).toMatchObject({ section: 'needs-you', need: 'fix', label: 'Start failed: not-listed' })
    expect(p.expect).toBeTruthy()
    expect(ops(state)).toEqual(['retry', 'dismiss', 'discuss', 'open-issue'])
  })

  it('failed config-blocked (#1045)', () => {
    const state = busy({ kind: 'failed', launch, why: 'config-blocked', at: 't', blocked: { instance: 'claudeAgent_example-org', project: '43e16854' } })
    const p = run(state)
    expect(p).toMatchObject({
      section: 'waiting',
      label: 'Launch blocked: provider instance "claudeAgent_example-org" is disabled for project 43e16854',
    })
    expect(p.expect).toBeTruthy()
    expect(ops(state)).toEqual(['retry', 'dismiss', 'open-issue'])
    // Without the parsed block the row still presents, with the plain reason.
    expect(run(busy({ kind: 'failed', launch, why: 'config-blocked', at: 't' })).label).toBe('Launch blocked')
  })

  it('a busy row uses the Work table whatever its facts', () => {
    const state = busy({ kind: 'working', thread, lastActivityAt: 't' }, { kind: 'closed', how: 'done', reviewItems: [] })
    expect(run(state)).toMatchObject({ section: 'running', label: 'Working' })
  })
})

describe('Facts table for stories and epics', () => {
  it('story ready', () => {
    expect(run(idle({ kind: 'ready' }))).toMatchObject({ section: 'ready', label: 'Ready' })
    expect(ops(idle({ kind: 'ready' }))).toEqual(['start', 'thread-on-this', 'open-issue', 'snooze', 'close'])
  })

  it('epic ready lists open stories and offers a thread only', () => {
    const p = run(idle({ kind: 'ready' }), none, 'epic', 4)
    expect(p).toMatchObject({ section: 'epics', label: '4 open stories' })
    expect(p.actions.map((a) => a.op)).toEqual(['thread-on-this', 'open-issue', 'snooze', 'close'])
  })

  // #553: Snooze belongs to the rows whose section present() moves to `snoozed`; needs-you rows ignore a snooze, so they list none.
  it('FACTS_TABLE lists snooze for draft, held and epic rows, and for no needs-you row', () => {
    const lists = (key: keyof typeof FACTS_TABLE) => FACTS_TABLE[key].actions.some((a) => a.op === 'snooze')
    for (const key of ['define', 'held-label', 'held-marker', 'epic-ready'] as const) expect(lists(key), key).toBe(true)
    const needsYou = (Object.keys(FACTS_TABLE) as Array<keyof typeof FACTS_TABLE>).filter((k) => FACTS_TABLE[k].section === 'needs-you')
    expect(needsYou.length).toBeGreaterThan(0)
    for (const key of needsYou) expect(lists(key), key).toBe(false)
  })

  it('in-review', () => {
    const s = idle({ kind: 'in-review', prs: [pr] })
    expect(run(s)).toMatchObject({ section: 'waiting', label: 'In review: PR #7' })
    expect(ops(s)).toEqual(['review', 'thread-on-this', 'open-issue', 'open-pr', 'close'])
  })

  it('needs-owner cards carry the subject title into the Approve and Owner-only questions', () => {
    const approve = present(idle({ kind: 'needs-owner', need: 'approve', detail: 'approve?' }), none, DEFAULT_REPO_POLICY, titled('Cache the picker feed'))
    expect(approve.decision?.question).toContain('Cache the picker feed')
    const spend = present(idle({ kind: 'needs-owner', need: 'answer', detail: 'Owner-only: spend' }), none, DEFAULT_REPO_POLICY, titled('Raise the budget'))
    expect(spend.decision?.question).toContain('Raise the budget')
    expect(spend.decision?.question).not.toMatch(/Owner-only/i)
  })

  it('needs-owner, each need', () => {
    const cases: Array<[Facts, object, string[]]> = [
      [{ kind: 'needs-owner', need: 'approve', detail: 'approve?' }, { section: 'needs-you', need: 'approve', label: 'Approve?' }, ['approve', 'thread-on-this', 'discuss', 'open-issue', 'close']],
      [{ kind: 'needs-owner', need: 'activate', detail: '' }, { section: 'proposed', label: 'Proposed epic' }, ['activate', 'thread-on-this', 'open-issue', 'close']],
      [{ kind: 'needs-owner', need: 'answer', detail: 'which db?' }, { section: 'needs-you', need: 'answer', label: 'which db?' }, ['answer', 'answer-with-text', 'thread-on-this', 'discuss', 'open-issue', 'close']],
      [{ kind: 'needs-owner', need: 'review', detail: 'x' }, { section: 'needs-you', need: 'review', label: 'Review' }, ['review', 'thread-on-this', 'discuss', 'open-issue', 'close']],
      [{ kind: 'needs-owner', need: 'define', detail: 'vague goal' }, { section: 'draft', label: 'Draft: vague goal' }, ['define', 'thread-on-this', 'open-issue', 'snooze', 'close']],
      [{ kind: 'needs-owner', need: 'repro', detail: 'no failing test posted yet' }, { section: 'ready', label: 'Repro: no failing test posted yet' }, ['repro', 'thread-on-this', 'open-issue', 'snooze', 'close']],
      [{ kind: 'needs-owner', need: 'verify', detail: '' }, { section: 'needs-you', need: 'verify', label: 'All stories closed' }, ['verify', 'thread-on-this', 'discuss', 'open-issue', 'close']],
      [{ kind: 'needs-owner', need: 'stopped', detail: '' }, { section: 'needs-you', need: 'stopped', label: 'Marked active, no thread' }, ['start', 'bind', 'thread-on-this', 'discuss', 'open-issue', 'close']],
      [{ kind: 'needs-owner', need: 'done-claimed', detail: '' }, { section: 'needs-you', need: 'review', label: 'Thread says done' }, ['thread-on-this', 'discuss', 'open-issue', 'close']],
    ]
    for (const [facts, expected, expectedOps] of cases) {
      expect(run(idle(facts), none, 'epic')).toMatchObject(expected)
      expect(ops(idle(facts), none, 'epic')).toEqual(expectedOps)
    }
  })

  it('stopped: Start asks for confirmation', () => {
    const start = run(idle({ kind: 'needs-owner', need: 'stopped', detail: '' })).actions[0]
    expect(start).toEqual({ op: 'start', confirm: 'a thread outside docketship may be working on this' })
  })

  it('blocked', () => {
    const s = idle({ kind: 'blocked', refs: ['o/r#12', 'o/r#13'] })
    expect(run(s)).toMatchObject({ section: 'waiting', label: 'Blocked on #12, #13' })
    expect(ops(s)).toEqual(['unblock', 'thread-on-this', 'open-issue', 'open-blocker', 'snooze', 'close'])
  })

  describe('held external (docketship flux-gates)', () => {
    const text = 'MechE sign-off (djcurran17, kiya-Rah)'
    const external = idle({ kind: 'held', why: { code: 'external', text } })
    const blockedOps = ['start', 'start-new', 'release', 'approve', 'fix', 'unblock', 'define', 'repro']

    it('reads Waiting on <text> in the waiting section with no launch or release action', () => {
      expect(run(external)).toMatchObject({ section: 'waiting', label: `Waiting on ${text}` })
      const listed = ops(external)
      for (const op of blockedOps) expect(listed).not.toContain(op)
      expect(listed).toEqual(['thread-on-this', 'open-issue', 'snooze', 'close'])
    })

    it('adds Open PR, and makes it the primary, when the story has an open closing PR', () => {
      const withPr = idle({ kind: 'held', why: { code: 'external', text, prs: [pr] } })
      expect(ops(withPr)).toEqual(['thread-on-this', 'open-issue', 'open-pr', 'snooze', 'close'])
      expect(run(withPr).primary).toBe('open-pr')
    })

    it('has Open issue as the primary when there is no PR', () => {
      expect(run(external).primary).toBe('open-issue')
    })

    it('a snoozed external hold moves to snoozed', () => {
      expect(run(external, ann({ snoozed: { until: '2026-10-20' } })).section).toBe('snoozed')
    })
  })

  it('held, each reason', () => {
    const label = run(idle({ kind: 'held', why: { code: 'on-hold-label' } }))
    expect(label).toMatchObject({ section: 'held' })
    expect(label.label.startsWith('Held: ')).toBe(true)
    expect(ops(idle({ kind: 'held', why: { code: 'on-hold-label' } }))).toEqual(['release', 'unblock', 'thread-on-this', 'open-issue', 'snooze', 'close'])
    const marker = run(idle({ kind: 'held', why: { code: 'marker', text: 'waiting on legal' } }))
    expect(marker).toMatchObject({ section: 'held', label: 'Held: waiting on legal' })
    const data = run(idle({ kind: 'held', why: { code: 'data', finding: { code: 'cycle', text: 'a -> b -> a' } } }))
    expect(data).toMatchObject({ section: 'tidy', primary: 'fix', label: 'a -> b -> a' })
    expect(data.need).toBeUndefined()
    expect(data.actions.map((a) => a.op)).toEqual(['fix', 'thread-on-this', 'open-issue', 'close'])
  })

  it('deferred', () => {
    const s = idle({ kind: 'deferred', until: '2026-10-12' })
    expect(run(s)).toMatchObject({ section: 'waiting', label: 'Deferred until 2026-10-12' })
    expect(ops(s)).toEqual(['undefer', 'thread-on-this', 'open-issue', 'close'])
  })

  it('closed with review items', () => {
    const s = idle({ kind: 'closed', how: 'done', reviewItems: [{ text: 'a', referencePath: null }, { text: 'b', referencePath: null }] })
    expect(run(s)).toMatchObject({ section: 'needs-you', need: 'accept', label: '2 items to accept' })
    expect(ops(s)).toEqual(['accept-item', 'file-follow-up', 'thread-on-this', 'discuss', 'open-issue', 'reopen'])
  })

  it('closed, done and dropped', () => {
    expect(run(idle({ kind: 'closed', how: 'done', reviewItems: [] }))).toMatchObject({ section: 'done', label: 'Done' })
    expect(run(idle({ kind: 'closed', how: 'dropped', reviewItems: [] }))).toMatchObject({ section: 'done', label: 'Dropped' })
    expect(ops(idle({ kind: 'closed', how: 'done', reviewItems: [] }))).toEqual(['thread-on-this', 'open-issue', 'reopen'])
  })
})

describe('PR and env table', () => {
  it('draft', () => {
    expect(run(idle({ kind: 'draft' }), none, 'pr')).toMatchObject({ section: 'waiting', label: 'Draft PR' })
    expect(ops(idle({ kind: 'draft' }), none, 'pr')).toEqual(['thread-on-this', 'open-pr'])
  })

  it('checking', () => {
    expect(run(idle({ kind: 'checking' }), none, 'pr')).toMatchObject({ section: 'waiting', label: 'Checks running' })
    // docketship#3247: a PR waiting only on GitHub's mergeability names that, not a CI wait.
    expect(run(idle({ kind: 'checking', uncomputed: true }), none, 'pr')).toMatchObject({ section: 'waiting', label: 'GitHub has not computed mergeability' })
    expect(ops(idle({ kind: 'checking' }), none, 'pr')).toEqual(['thread-on-this', 'open-pr'])
  })

  it('a red row from a stale pending status names the status and when it started pending (#1459)', () => {
    const s = idle({ kind: 'red', why: ['stale-status'], staleStatus: { name: 'moscow-review', since: '2026-11-01T10:00:00.000Z' } })
    const p = run(s, none, 'pr')
    expect(p).toMatchObject({ section: 'needs-you', need: 'fix', label: 'Red: status moscow-review pending since 2026-11-01T10:00:00.000Z' })
    expect(ops(s, none, 'pr')).toEqual(['fix', 'rerun-checks', 'close-pr', 'thread-on-this', 'discuss', 'open-pr'])
  })

  it('closing-closed reads needs-you with the close-or-reopen text and a Close PR primary (#1937)', () => {
    const s = idle({ kind: 'closing-closed' })
    expect(run(s, none, 'pr')).toMatchObject({ section: 'needs-you', need: 'close', primary: 'close-pr', label: 'closing stories closed: close or reopen' })
    expect(ops(s, none, 'pr')).toEqual(['close-pr', 'thread-on-this', 'discuss', 'open-pr'])
  })

  it('red with queue-ejected names the merge queue (docketship#3983)', () => {
    const s = idle({ kind: 'red', why: ['queue-ejected'] })
    expect(run(s, none, 'pr')).toMatchObject({ section: 'needs-you', need: 'fix', label: 'Red: removed from the merge queue' })
  })

  it('red with batch-failed names the batch run (docketship#4085)', () => {
    const s = idle({ kind: 'red', why: ['batch-failed'] })
    expect(run(s, none, 'pr')).toMatchObject({ section: 'needs-you', need: 'fix', label: 'Red: failed the batch run' })
  })

  it('a thread that said it was done does not hold a PR a batch run blamed: the done claim is stale (docketship#4085)', () => {
    const done = (facts: object): RowState => ({ kind: 'busy', t3: 'ok', work: { kind: 'ended', ending: { kind: 'claims-done' }, draining: false }, facts }) as unknown as RowState
    expect(staleDoneClaim(done({ kind: 'red', why: ['batch-failed'] }))).toBe(true)
  })

  it('a thread that said it was done does not hold a PR the merge queue removed: the done claim is stale (docketship#3983)', () => {
    const done = (facts: object): RowState => ({ kind: 'busy', t3: 'ok', work: { kind: 'ended', ending: { kind: 'claims-done' }, draining: false }, facts }) as unknown as RowState
    expect(staleDoneClaim(done({ kind: 'red', why: ['queue-ejected'] }))).toBe(true)
    expect(staleDoneClaim(done({ kind: 'red', why: ['changes-requested'] }))).toBe(false)
  })

  it('red names the reasons', () => {
    const s = idle({ kind: 'red', why: ['checks', 'conflict'] })
    const p = run(s, none, 'pr')
    expect(p).toMatchObject({ section: 'needs-you', need: 'fix' })
    expect(p.label.startsWith('Red: ')).toBe(true)
    expect(p.label).toContain('checks')
    expect(p.label).toContain('conflict')
    expect(ops(s, none, 'pr')).toEqual(['fix', 'rerun-checks', 'close-pr', 'thread-on-this', 'discuss', 'open-pr'])
  })

  // docketship#3214: a red needs-you card never reads "This row waits on you." with no buttons.
  it('red carries a decision with Fix again and Close PR, not the fallback line', () => {
    const p = run(idle({ kind: 'red', why: ['checks', 'conflict'] }), none, 'pr')
    expect(p.decision?.why).not.toBe('This row waits on you.')
    expect(p.decision?.options.map((o) => o.op)).toEqual(['fix', 'close-pr'])
  })

  it('needs-review names the holds', () => {
    const s = idle({ kind: 'needs-review', holds: ['needs-review label', 'no CI'] })
    expect(run(s, none, 'pr')).toMatchObject({ section: 'needs-you', need: 'review', label: 'Review: needs-review label; no CI' })
    expect(ops(s, none, 'pr')).toEqual(['merge', 'review', 'mark-reviewed', 'close-pr', 'thread-on-this', 'discuss', 'open-pr'])
  })

  // #3191: an idle held PR no thread asked James about offers Merge and Close PR, so James needs no Mark reviewed press before Merge.
  it('needs-review: Merge names the holds in its confirm and is disabled when the PR has no CI', () => {
    const held = run(idle({ kind: 'needs-review', holds: ['risk some'] }), none, 'pr').actions
    expect(held.find((a) => a.op === 'merge')).toEqual({ op: 'merge', confirm: 'Merge this PR? It is held: risk some' })
    expect(held.find((a) => a.op === 'close-pr')?.confirm).toBe('Close this PR? Its change will not land.')
    const noCi = run(idle({ kind: 'needs-review', holds: ['no CI', 'risk some'] }), none, 'pr').actions
    expect(noCi.find((a) => a.op === 'merge')?.disabled).toBe('CI is not green at this head: the PR has no checks')
  })

  // docketship#4773: the hold lifts when the blocker closes, so the row waits and asks the owner nothing; Merge stays as the override.
  it('needs-review held only by blockers waits, names them, and keeps Merge with a confirm', () => {
    const s = idle({ kind: 'needs-review', holds: ['blocked by o/r#9', 'blocked by o/r#8'] })
    const p = run(s, none, 'pr')
    expect(p).toMatchObject({ section: 'waiting', primary: 'open-pr', label: 'Blocked by o/r#9, o/r#8' })
    expect(p.need).toBeUndefined()
    expect(p.decision).toBeUndefined()
    expect(ops(s, none, 'pr')).toEqual(['merge', 'thread-on-this', 'open-pr'])
    expect(p.actions.find((a) => a.op === 'merge')?.confirm).toBe('Merge this PR? It is held: blocked by o/r#9; blocked by o/r#8')
  })

  it('needs-review held by a blocker and another hold still asks the owner, and the card names the blocker in words', () => {
    const p = run(idle({ kind: 'needs-review', holds: ['touches infra/**', 'blocked by o/r#9'] }), none, 'pr')
    expect(p).toMatchObject({ section: 'needs-you', need: 'review' })
    expect(p.decision?.question).toBe('Review this PR and let it merge? It touches infra/**, and o/r#9 still blocks its story.')
    expect(p.decision?.why).not.toContain('blocked by')
  })

  // docketship#4829: a blocker GitHub only counts has no ref, so the card's sentence can start with its words.
  it('needs-review held by an unlisted blocker and a refusal starts the sentence with a capital', () => {
    const p = run(idle({ kind: 'needs-review', holds: ['merge refused: the base branch moved', 'blocked by an issue GitHub does not list (it blocks o/r#7)'] }), none, 'pr')
    expect(p.decision?.question).toContain('? An issue GitHub does not list (it blocks o/r#7) still blocks its story, and GitHub refused the merge')
  })

  it('auto', () => {
    const s = idle({ kind: 'auto', mergesAt: '2026-10-09T18:00:00.000Z' })
    const p = run(s, none, 'pr')
    expect(p).toMatchObject({ section: 'waiting' })
    expect(p.label.startsWith('Auto-merges at ')).toBe(true)
    expect(ops(s, none, 'pr')).toEqual(['merge-now', 'thread-on-this', 'open-pr'])
  })

  // reqts/merge-queue-enqueue.md: a PR in the merge queue waits on GitHub, so the owner has nothing to merge and the row says why.
  it('mergeable and queued: waits, says it is in the merge queue, and offers no Merge', () => {
    const s = idle({ kind: 'mergeable', queued: true })
    expect(run(s, none, 'pr')).toMatchObject({ section: 'waiting', label: 'In the merge queue' })
    expect(ops(s, none, 'pr')).toEqual(['thread-on-this', 'open-pr'])
  })

  it('mergeable: Merge asks for confirmation', () => {
    const p = run(idle({ kind: 'mergeable' }), none, 'pr')
    expect(p).toMatchObject({ section: 'needs-you', need: 'merge', label: 'Ready to merge' })
    expect(p.actions).toEqual([{ op: 'merge', confirm: 'Merge this PR?' }, { op: 'thread-on-this' }, { op: 'discuss' }, { op: 'open-pr' }])
  })

  it('closed PR leaves the list with no actions', () => {
    const p = run(idle({ kind: 'closed', how: 'merged' }), none, 'pr')
    expect(p).toMatchObject({ section: 'done', label: 'Merged', actions: [] })
    expect(run(idle({ kind: 'closed', how: 'closed' }), none, 'pr').label).toBe('Closed')
  })

  it('env red', () => {
    const s = idle({ kind: 'env-red', branch: 'develop', sha: '0123456789abcdef' })
    expect(run(s, none, 'env')).toMatchObject({ section: 'needs-you', need: 'fix', label: 'develop red at 0123456' })
    expect(ops(s, none, 'env')).toEqual(['fix', 'thread-on-this', 'discuss'])
  })
})

describe('annotations', () => {
  it('snoozed moves ready, waiting, held, draft and epics rows to snoozed and swaps Snooze for Unsnooze', () => {
    const snoozed = ann({ snoozed: { until: null } })
    const p = run(idle({ kind: 'ready' }), snoozed)
    expect(p.section).toBe('snoozed')
    expect(p.actions.map((a) => a.op)).toEqual(['start', 'thread-on-this', 'open-issue', 'unsnooze', 'close'])
    expect(run(idle({ kind: 'blocked', refs: ['o/r#1'] }), snoozed).section).toBe('snoozed')
    expect(run(idle({ kind: 'held', why: { code: 'on-hold-label' } }), snoozed).section).toBe('snoozed')
    expect(run(idle({ kind: 'needs-owner', need: 'define', detail: 'd' }), snoozed).section).toBe('snoozed')
    expect(run(idle({ kind: 'ready' }), snoozed, 'epic', 2).section).toBe('snoozed')
  })

  it('a snoozed row without a Snooze action gains Unsnooze', () => {
    const p = run(idle({ kind: 'held', why: { code: 'on-hold-label' } }), ann({ snoozed: { until: '2026-10-20' } }))
    expect(p.actions.map((a) => a.op)).toContain('unsnooze')
    expect(p.actions.map((a) => a.op)).not.toContain('snooze')
  })

  it('needs-you and running rows ignore a snooze', () => {
    const snoozed = ann({ snoozed: { until: null } })
    expect(run(idle({ kind: 'needs-owner', need: 'answer', detail: 'q' }), snoozed).section).toBe('needs-you')
    expect(run(busy({ kind: 'working', thread, lastActivityAt: 't' }), snoozed).section).toBe('running')
    expect(run(idle({ kind: 'mergeable' }), snoozed, 'pr').section).toBe('needs-you')
  })

  it('goalMissed moves a running busy row to tidy with no need and Reply as the primary', () => {
    const p = run(busy({ kind: 'working', thread, lastActivityAt: 't' }), ann({ goalMissed: true }))
    expect(p).toMatchObject({ section: 'tidy', label: 'No GOAL line', primary: 'reply' })
    expect(p.need).toBeUndefined()
    expect(p.actions.map((a) => a.op)).toEqual(['open', 'reply', 'stop', 'open-issue'])
  })

  it('goalMissed keeps the section, need and label of a row that is already a question for James', () => {
    const p = run(busy({ kind: 'asking', thread, question: 'ship it?' }), ann({ goalMissed: true }))
    expect(p).toMatchObject({ section: 'needs-you', need: 'answer', label: 'Asking: ship it?', primary: 'reply' })
    expect(p.actions.map((a) => a.op)).toContain('reply')
  })

  it('goalMissed keeps the section and label of an ended question and adds Reply once', () => {
    const state = busy(ended({ kind: 'question', text: 'which one?' }))
    const base = run(state)
    const p = run(state, ann({ goalMissed: true }))
    expect(p).toMatchObject({ section: base.section, need: base.need, label: base.label, primary: base.primary })
    expect(p.section).toBe('needs-you')
    expect(p.actions.filter((a) => a.op === 'reply')).toHaveLength(1)
  })

  it('a stale snooze leaves a tidy row in tidy, since tidy rows offer no Snooze (a goal-missed thread stays visible)', () => {
    const p = run(idle({ kind: 'held', why: { code: 'data', finding: { code: 'cycle', text: 'a -> b -> a' } } }), ann({ snoozed: { until: null } }))
    expect(p.section).toBe('tidy')
  })

  it('parked moves an ended silent or missing row to waiting with the reason and keeps Open and Settle', () => {
    const parked = ann({ parked: 'James keeps the alias' })
    for (const kind of ['silent', 'missing'] as const) {
      const p = run(busy({ kind: 'ended', thread, ending: { kind }, draining: false }), parked)
      expect(p).toMatchObject({ section: 'waiting', label: 'Waiting: James keeps the alias' })
      expect(p.need).toBeUndefined()
      expect(p.actions.map((a) => a.op)).toEqual(['open', 'settle', 'open-issue'])
      expect(p.primary).toBe('open')
    }
  })

  it('parked leaves a running thread and an ended question as they were', () => {
    const parked = ann({ parked: 'James keeps the alias' })
    expect(run(busy({ kind: 'working', thread, lastActivityAt: 't' }), parked).section).toBe('running')
    expect(run(busy({ kind: 'ended', thread, ending: { kind: 'question', text: 'q?' }, draining: false }), parked).section).toBe('needs-you')
  })

  it('goalMissed does not duplicate Reply', () => {
    const p = run(busy({ kind: 'asking', thread, question: 'q' }), ann({ goalMissed: true }))
    expect(p.actions.filter((a) => a.op === 'reply')).toHaveLength(1)
  })

  it('stale, new and inReviewHidden change nothing', () => {
    const base = run(idle({ kind: 'ready' }))
    expect(run(idle({ kind: 'ready' }), ann({ stale: { since: 't' }, new: true, inReviewHidden: true }))).toEqual(base)
  })
})

describe('T3 unreadable', () => {
  const launchOps = ['start', 'start-new', 'answer', 'answer-with-text', 'review', 'define', 'repro', 'verify', 'unblock', 'fix', 'thread-on-this', 'retry']

  it('removes every launch action and appends (T3 unreadable) to the label', () => {
    const p = run(idle({ kind: 'ready' }, 'unknown'))
    expect(p.label).toBe('Ready (T3 unreadable)')
    expect(p.actions.map((a) => a.op)).toEqual(['open-issue', 'snooze', 'close'])
    expect(p.primary).toBe('open-issue')
  })

  it('names the failure in the label when the row carries one', () => {
    const withWhy = (t3Why: SourceProblem) => ({ ...idle({ kind: 'ready' }, 'unknown'), t3Why }) as RowState
    expect(run(withWhy({ kind: 't3-db-locked' })).label).toBe('Ready (T3 database locked, retrying)')
    expect(run(withWhy({ kind: 't3-db-missing' })).label).toBe('Ready (T3 database not found)')
    expect(run(withWhy({ kind: 't3-schema-changed' })).label).toBe('Ready (T3 database schema changed)')
    expect(run(withWhy({ kind: 'network' })).label).toBe('Ready (T3 environment unreachable: network)')
  })

  it('moves a removed launch primary to the first Go to link, and keeps a primary that is not a launch op', () => {
    expect(run(idle({ kind: 'needs-owner', need: 'answer', detail: '' }, 'unknown')).primary).toBe('open-issue')
    expect(run(idle({ kind: 'needs-owner', need: 'approve', detail: '' }, 'unknown')).primary).toBe('open-issue')
    expect(run(idle({ kind: 'in-review', prs: [pr] }, 'unknown')).primary).toBe('open-pr')
  })

  it('keeps non-launch actions such as Bind and Open PR', () => {
    expect(ops(idle({ kind: 'needs-owner', need: 'stopped', detail: '' }, 'unknown'))).toEqual(['bind', 'open-issue', 'close'])
    expect(ops(idle({ kind: 'in-review', prs: [pr] }, 'unknown'))).toEqual(['open-issue', 'open-pr', 'close'])
    // Story #718: Approve starts a walkthrough thread, so it is a launch op and goes with them while T3 is unreadable.
    expect(ops(idle({ kind: 'needs-owner', need: 'approve', detail: '' }, 'unknown'))).toEqual(['open-issue', 'close'])
  })

  it('leaves no launch action on any idle facts', () => {
    for (const row of idleCases()) {
      const p = run(idle(row.facts, 'unknown'), none, row.subject, 3)
      expect(p.actions.filter((a) => launchOps.includes(a.op))).toEqual([])
      expect(p.label.endsWith('(T3 unreadable)')).toBe(true)
    }
  })

  it('t3 ok keeps the launch actions', () => {
    expect(ops(idle({ kind: 'ready' }, 'ok'))).toContain('start')
  })
})

// --- Exhaustive table ---

describe('every RowState variant presents', () => {
  const assertValid = (state: RowState, kind: SubjectKind) => {
    const p = run(state, none, kind, 2)
    expect(SECTIONS).toContain(p.section)
    expect(p.label.length).toBeGreaterThan(0)
    expect(Array.isArray(p.actions)).toBe(true)
  }

  for (const c of busyCases()) {
    it(`busy: ${c.name}`, () => {
      for (const kind of ['story', 'epic', 'pr', 'env'] as const) assertValid(busy(c.work), kind)
    })
  }

  for (const c of idleCases()) {
    for (const t3 of ['ok', 'unknown'] as const) {
      it(`idle: ${c.name} (t3 ${t3})`, () => assertValid(idle(c.facts, t3), c.subject))
    }
  }

  it('exports the tables as data', () => {
    expect(Object.keys(WORK_TABLE).length).toBeGreaterThanOrEqual(13)
    expect(Object.keys(FACTS_TABLE).length).toBeGreaterThanOrEqual(25)
    for (const rule of [...Object.values(WORK_TABLE), ...Object.values(FACTS_TABLE)]) expect(SECTIONS).toContain(rule.section)
  })
})

// Row actions: every row has a primary, and the action list follows the four groups (reqts/row-actions-ux.md §1, §5).
describe('groups, links and primaries', () => {
  const runWith = (state: RowState, subject: { kind: SubjectKind; epic?: boolean; closesIssue?: boolean; openChildren?: number }, annotations = none) =>
    present(state, annotations, DEFAULT_REPO_POLICY, subject)
  const opsWith = (state: RowState, subject: { kind: SubjectKind; epic?: boolean; closesIssue?: boolean }, annotations = none) =>
    runWith(state, subject, annotations).actions.map((a) => a.op)

  it('a story with a parent epic lists Open issue and Open epic in Go to', () => {
    expect(opsWith(idle({ kind: 'ready' }), { kind: 'story', epic: true })).toEqual(['start', 'thread-on-this', 'open-issue', 'open-epic', 'snooze', 'close'])
  })

  it('a story with no parent epic lists no Open epic', () => {
    expect(opsWith(idle({ kind: 'ready' }), { kind: 'story', epic: false })).toEqual(['start', 'thread-on-this', 'open-issue', 'snooze', 'close'])
  })

  it('a ready epic takes Thread on this as its primary', () => {
    expect(runWith(idle({ kind: 'ready' }), { kind: 'epic', epic: false }).primary).toBe('thread-on-this')
  })

  it('a closed story takes Open issue as its primary and offers Thread on this', () => {
    const p = runWith(idle({ kind: 'closed', how: 'done', reviewItems: [] }), { kind: 'story', epic: true })
    expect(p.primary).toBe('open-issue')
    expect(p.actions.map((a) => a.op)).toEqual(['thread-on-this', 'open-issue', 'open-epic', 'reopen'])
  })

  it('a blocked story takes Open blocker as its primary and offers Unblock', () => {
    const p = runWith(idle({ kind: 'blocked', refs: ['o/r#1'] }), { kind: 'story', epic: true })
    expect(p.primary).toBe('open-blocker')
    expect(p.actions.map((a) => a.op)).toEqual(['unblock', 'thread-on-this', 'open-issue', 'open-blocker', 'open-epic', 'snooze', 'close'])
  })

  it('a draft PR takes Open PR as its primary, and Open issue only when it closes an issue', () => {
    const state = idle({ kind: 'draft' })
    expect(runWith(state, { kind: 'pr' }).primary).toBe('open-pr')
    expect(opsWith(state, { kind: 'pr' })).toEqual(['thread-on-this', 'open-pr'])
    expect(opsWith(state, { kind: 'pr', closesIssue: true })).toEqual(['thread-on-this', 'open-pr', 'open-issue'])
  })

  it('a working row takes Open as its primary and lists Reply', () => {
    const p = runWith(busy({ kind: 'working', thread, lastActivityAt: 't' }), { kind: 'story', epic: true })
    expect(p.primary).toBe('open')
    expect(p.actions.map((a) => a.op)).toEqual(['open', 'reply', 'stop', 'open-issue', 'open-epic'])
  })

  it('an unlisted Starting row takes Open issue as its primary and lists no Cancel', () => {
    const p = runWith(busy({ kind: 'starting', launch, listed: false, step: 'worktree', since: 't' }), { kind: 'story', epic: true })
    expect(p.primary).toBe('open-issue')
    expect(p.actions.map((a) => a.op)).toEqual(['open-issue', 'open-epic'])
  })

  it('a done-unseen row takes Open as its primary', () => {
    const state = busy(ended({ kind: 'claims-done' }, false, true), { kind: 'closed', how: 'done', reviewItems: [] })
    const p = runWith(state, { kind: 'story', epic: true })
    expect(p.primary).toBe('open')
    expect(p.actions.map((a) => a.op)).toEqual(['dismiss', 'open', 'reply', 'discuss', 'open-issue', 'open-epic'])
  })

  // docketship#3567: a done-unseen card whose stored brief lists options rendered them as plain text, because the row offered no text op for a press to send through.
  it('a done-unseen row offers Reply, so the options of its brief press for real', () => {
    for (const ending of [{ kind: 'claims-done' }, { kind: 'missing' }] as const) {
      const state = busy(ended(ending, false, true), { kind: 'closed', how: 'done', reviewItems: [] })
      expect(ops(state, none, 'story')).toContain('reply')
    }
  })

  it('a waiting-on row with a PR takes Open PR as its primary; with none it takes Open', () => {
    expect(runWith(busy(ended({ kind: 'waiting-on', pr, text: 'CI', wait: { kind: 'checks', pr } })), { kind: 'story', epic: false }).primary).toBe('open-pr')
    expect(runWith(busy(ended({ kind: 'waiting-on', pr: null, text: 'a person', wait: { kind: 'person', login: 'kiya' } })), { kind: 'story', epic: false }).primary).toBe('open')
  })

  it('goalMissed places Reply in the Thread group', () => {
    const p = runWith(busy({ kind: 'working', thread, lastActivityAt: 't' }), { kind: 'story', epic: false }, ann({ goalMissed: true }))
    expect(p.actions.map((a) => a.op)).toEqual(['open', 'reply', 'stop', 'open-issue'])
  })

  it('a snooze puts Unsnooze in Manage and keeps the primary', () => {
    const p = runWith(idle({ kind: 'ready' }), { kind: 'story', epic: false }, ann({ snoozed: { until: null, fingerprint: 'x' } as PresentAnnotations['snoozed'] }))
    expect(p.primary).toBe('start')
    expect(p.actions.map((a) => a.op)).toEqual(['start', 'thread-on-this', 'open-issue', 'unsnooze', 'close'])
  })
})

describe('Confirm text and link gates', () => {
  const confirmOf = (state: RowState, op: string, kind: SubjectKind = 'story'): string | undefined =>
    run(state, none, kind).actions.find((a) => a.op === op)?.confirm

  it('a stalled row lists no Start new, because the stalled thread stays bound and running', () => {
    expect(ops(busy({ kind: 'stalled', thread, why: 'quiet', since: 't' }))).not.toContain('start-new')
  })

  it('Close names what stays open, by state', () => {
    expect(confirmOf(idle({ kind: 'ready' }, 'ok'), 'close', 'epic')).toBe('Close this epic? Its open stories stay open.')
    expect(confirmOf(idle({ kind: 'in-review', prs: [pr] }), 'close')).toBe('Close this issue? Its PR stays open.')
    expect(confirmOf(idle({ kind: 'ready' }), 'close')).toBe('Close this issue?')
    expect(confirmOf(idle({ kind: 'blocked', refs: ['o/r#1'] }), 'close')).toBe('Close this issue?')
  })

  it('Open issue is omitted for a story or epic whose url is empty', () => {
    const noUrl = (kind: SubjectKind) => present(idle({ kind: 'ready' }), none, DEFAULT_REPO_POLICY, { kind, url: '' }).actions.map((a) => a.op)
    expect(noUrl('story')).not.toContain('open-issue')
    expect(noUrl('epic')).not.toContain('open-issue')
    expect(present(idle({ kind: 'ready' }), none, DEFAULT_REPO_POLICY, { kind: 'story', url: 'https://github.com/o/r/issues/1' }).actions.map((a) => a.op)).toContain('open-issue')
  })

  it('a closed story with no url has no primary link', () => {
    const p = present(idle({ kind: 'closed', how: 'done', reviewItems: [] }), none, DEFAULT_REPO_POLICY, { kind: 'story', url: '' })
    expect(p.actions.map((a) => a.op)).not.toContain('open-issue')
    expect(p.primary).toBeUndefined()
  })
})

// #688: every presented state key, with its overlays, has a primary op (a link counts). Two named exceptions.
describe('every presented state has a primary', () => {
  const URL = 'https://github.com/o/r/issues/1'
  const withUrl = (state: RowState, kind: SubjectKind, annotations = none) =>
    present(state, annotations, DEFAULT_REPO_POLICY, { kind, url: URL, epic: true, openChildren: 2, closesIssue: true })
  const assertPrimary = (label: string, p: ReturnType<typeof withUrl>) => {
    expect(p.primary, label).toBeDefined()
    expect(p.actions.map((a) => a.op), label).toContain(p.primary)
  }
  // Exception 1: a merged or closed PR leaves the list, so its row needs no primary.
  const isPrClosed = (facts: Facts) => facts.kind === 'closed' && !('reviewItems' in facts)

  it('names the exceptions: pr-closed has no primary, a story with url "" has no link primary', () => {
    expect(FACTS_TABLE['pr-closed'].primary).toBeUndefined()
    expect(idleCases().filter((c) => isPrClosed(c.facts)).map((c) => c.name)).toEqual(['pr closed merged', 'pr closed closed'])
    const noLink = present(idle({ kind: 'closed', how: 'done', reviewItems: [] }), none, DEFAULT_REPO_POLICY, { kind: 'story', url: '' })
    expect(noLink.primary).toBeUndefined()
  })

  it('every WORK_TABLE and FACTS_TABLE key except pr-closed declares a primary that is one of its actions', () => {
    for (const [key, rule] of Object.entries(FACTS_TABLE)) {
      if (key === 'pr-closed') continue
      expect(rule.primary, key).toBeDefined()
    }
    for (const [key, rule] of Object.entries(WORK_TABLE)) expect(rule.primary, key).toBeDefined()
  })

  const overlays: Array<[string, PresentAnnotations]> = [
    ['no overlay', none],
    ['snoozed', ann({ snoozed: { until: null, fingerprint: 'x' } as PresentAnnotations['snoozed'] })],
  ]

  for (const c of busyCases()) {
    const variants: Array<[string, PresentAnnotations]> = [...overlays, ['goalMissed', ann({ goalMissed: true })], ['parked', ann({ parked: 'waiting on a person' })]]
    for (const [name, annotations] of variants) {
      it(`busy: ${c.name} / ${name}`, () => assertPrimary(c.name, withUrl(busy(c.work), 'story', annotations)))
    }
  }

  it('done-unseen has a primary, alone and with a snooze', () => {
    const state = busy(ended({ kind: 'claims-done' }, false, true), { kind: 'closed', how: 'done', reviewItems: [] })
    for (const [, annotations] of overlays) assertPrimary('done-unseen', withUrl(state, 'story', annotations))
  })

  for (const c of idleCases()) {
    if (isPrClosed(c.facts)) continue
    for (const t3 of ['ok', 'unknown'] as const) {
      for (const [name, annotations] of overlays) {
        it(`idle: ${c.name} / t3 ${t3} / ${name}`, () => assertPrimary(c.name, withUrl(idle(c.facts, t3), c.subject, annotations)))
      }
    }
  }
})

// docketship#3204: a merge-hold ask that went red leaves needs-you; the Fix runs.
describe('a merge-hold ask whose PR went red (docketship#3204)', () => {
  const askWork = ended({ kind: 'waiting-on', pr: null, wait: { kind: 'james' }, text: 'merge hold: touches infra/** (once CI is green on 6bb6a3f9)' })
  const prSubject = { kind: 'pr' as const, closesIssue: true }

  it('presents outside needs-you, says the Fix runs, and offers no merge', () => {
    const p = present(busy(askWork, { kind: 'red', why: ['conflict'] }), none, DEFAULT_REPO_POLICY, prSubject)
    expect(p.section).toBe('waiting')
    expect(p.label).toBe('Red since the merge ask: merge conflict; Fix runs')
    expect(p.need).toBeUndefined()
    expect(p.actions.map((a) => a.op)).not.toContain('merge')
    expect(p.primary).not.toBe('merge')
  })

  it('offers Resolve conflict to the thread that asked for the merge', () => {
    const p = present(busy(askWork, { kind: 'red', why: ['conflict'], base: 'develop' }), none, DEFAULT_REPO_POLICY, prSubject)
    expect(p.actions.map((a) => a.op)).toContain('resolve-conflict')
  })

  it('keeps the merge-hold card in needs-you while the facts read needs-review', () => {
    const p = present(busy(askWork, { kind: 'needs-review', holds: ['touches infra/**'] }), none, DEFAULT_REPO_POLICY, prSubject)
    expect(p.section).toBe('needs-you')
    expect(p.label).toBe('Merge hold: touches infra/**')
    expect(p.actions[0]?.op).toBe('merge')
  })
})

// A held PR whose thread ended offered only the thread's buttons, so the owner's "Ready" went to the thread as text, which cannot record a review, and the card came back (#1577: 11 presses).
describe('a needs-review PR whose thread ended keeps the review buttons', () => {
  const prSubject = { kind: 'pr' as const, closesIssue: true }
  const facts = { kind: 'needs-review' as const, holds: ['touches infra/**'] }
  it.each([
    ['claims done', ended({ kind: 'claims-done' })],
    ['waits on the owner', ended({ kind: 'waiting-on', pr: null, wait: { kind: 'james' }, text: 'press Mark reviewed on the PR row' })],
  ])('offers Mark reviewed and Close PR when the thread %s', (_name, work) => {
    const actions = present(busy(work, facts), none, DEFAULT_REPO_POLICY, prSubject).actions
    expect(actions.map((a) => a.op)).toEqual(expect.arrayContaining(['mark-reviewed', 'close-pr']))
    expect(new Set(actions.map((a) => a.op)).size).toBe(actions.length)
  })
  it('adds no review buttons while the thread still works', () => {
    const ops = present(busy({ kind: 'working', launch: { threadId: 't', kind: 'fix' } } as never, facts), none, DEFAULT_REPO_POLICY, prSubject).actions.map((a) => a.op)
    expect(ops).not.toContain('mark-reviewed')
  })
})

describe('a conflicting PR whose thread ended waiting on the owner (docketship#3456)', () => {
  const ask = ended({ kind: 'waiting-on', pr: null, wait: { kind: 'james' }, text: 'press Merge on PR 7 once CI is green on 6bb6a3f9' })
  const prSubject = { kind: 'pr' as const, closesIssue: true }

  it('presents outside needs-you as rebasing, with no decision and no merge', () => {
    for (const why of [['conflict'], ['checks', 'conflict']] as const) {
      const p = present(busy(ask, { kind: 'red', why: [...why], base: 'develop' }), none, DEFAULT_REPO_POLICY, prSubject)
      expect(p.section).toBe('waiting')
      expect(p.label).toMatch(/^Rebasing/)
      expect(p.decision).toBeUndefined()
      expect(p.need).toBeUndefined()
      expect(p.actions.map((a) => a.op)).not.toContain('merge')
    }
  })

  it('offers Resolve conflict while the thread rebases, and no rebase when only checks are red', () => {
    expect(present(busy(ask, { kind: 'red', why: ['conflict'], base: 'develop' }), none, DEFAULT_REPO_POLICY, prSubject).actions.map((a) => a.op)).toContain('resolve-conflict')
    expect(present(busy(ask, { kind: 'red', why: ['checks'] }), none, DEFAULT_REPO_POLICY, prSubject).actions.map((a) => a.op)).not.toContain('resolve-conflict')
  })

  it('returns to needs-you with a decision naming the spent cap once the thread used its nudges (docketship#3466)', () => {
    const p = present(busy(ask, { kind: 'red', why: ['conflict'], base: 'develop' }), { ...none, nudgeCapSpent: 2 }, DEFAULT_REPO_POLICY, prSubject)
    expect(p.section).toBe('needs-you')
    expect(p.label).toBe('Conflict unresolved: the thread used its 2 nudges')
    expect(p.decision?.question).toBe('The PR still conflicts with its base after the thread used its 2 nudges. Send it back to rebase?')
    expect(p.decision?.options[0]).toMatchObject({ op: 'reply', label: 'Rebase, then ask again' })
    expect(p.actions.map((a) => a.op)).toContain('discuss')
  })

  it('presents outside needs-you as Fixing for fixable red checks without a conflict, and returns to needs-you once nudges are spent', () => {
    for (const why of [['checks'], ['stale-status'], ['queue-ejected'], ['batch-failed']] as const) {
      const p = present(busy(ask, { kind: 'red', why: [...why] }), none, DEFAULT_REPO_POLICY, prSubject)
      expect(p.section).toBe('waiting')
      expect(p.label).toMatch(/^Fixing:/)
      expect(p.decision).toBeUndefined()
      expect(p.need).toBeUndefined()
      expect(p.actions.map((a) => a.op)).not.toContain('merge')
    }
    const spent = present(busy(ask, { kind: 'red', why: ['checks'] }), { ...none, nudgeCapSpent: 2 }, DEFAULT_REPO_POLICY, prSubject)
    expect(spent.section).toBe('needs-you')
    expect(spent.label).toBe('Red unresolved: the thread used its 2 nudges')
    expect(spent.decision).toBeDefined()
    // Process-only checks (moscow-review, hygiene) stay in needs-you because the thread cannot clear them.
    const processOnly = present(busy(ask, { kind: 'red', why: ['checks'], failing: [{ name: 'moscow-review', line: null }] }), none, DEFAULT_REPO_POLICY, prSubject)
    expect(processOnly.section).toBe('needs-you')
    expect(processOnly.decision).toBeDefined()
  })

  it('leaves a merge-hold ask on the stale-ask presentation of #3204', () => {
    const hold = ended({ kind: 'waiting-on', pr: null, wait: { kind: 'james' }, text: 'merge hold: touches infra/** (once CI is green on 6bb6a3f9)' })
    expect(present(busy(hold, { kind: 'red', why: ['conflict'] }), none, DEFAULT_REPO_POLICY, prSubject).label).toBe('Red since the merge ask: merge conflict; Fix runs')
  })
})

// docketship#3490: a held row and a spent merge carry who set the hold and when, and the sha and tries the hub spent.
describe('hold and refusal stamps (#3490)', () => {
  const at = '2026-11-13T03:00:00Z'
  const reason = 'merge refused: o/r#3455 has checks failing'

  it('a held row names who set the on-hold label and the day', () => {
    expect(run(idle({ kind: 'held', why: { code: 'on-hold-label', by: 'james', at } })).label).toBe('Held by james since 13 Nov')
  })

  it('a held row whose actor was deleted names the day alone', () => {
    expect(run(idle({ kind: 'held', why: { code: 'on-hold-label', by: null, at } })).label).toBe('Held since 13 Nov')
  })

  // docketship#3494: a marker hold names who wrote the marker and the day, as the on-hold hold does.
  it('a marker hold names who wrote the marker and the day', () => {
    expect(run(idle({ kind: 'held', why: { code: 'marker', text: 'waiting on legal', by: 'james', at } })).label).toBe('Held by james since 13 Nov')
    expect(run(idle({ kind: 'held', why: { code: 'marker', text: 'waiting on legal', by: null, at } })).label).toBe('Held since 13 Nov')
  })

  it('a marker hold with no comment stamp keeps the marker reason', () => {
    expect(run(idle({ kind: 'held', why: { code: 'marker', text: 'waiting on legal' } })).label).toBe('Held: waiting on legal')
  })

  it('a held row with no label event keeps its plain label', () => {
    expect(run(idle({ kind: 'held', why: { code: 'on-hold-label' } })).label).toBe('Held: on-hold label')
  })

  it('a merge refusal names the tries and the short sha beside the reason', () => {
    const refusal = { sha: '2d0155c80', tries: 3 }
    expect(run(idle({ kind: 'needs-review', holds: [reason], refusal }), none, 'pr').label).toBe(`Review: ${reason} (3 tries at 2d0155c)`)
    expect(run(idle({ kind: 'needs-review', holds: [reason], refusal: { sha: 'e8ab45f6a', tries: 1 } }), none, 'pr').label).toBe(`Review: ${reason} (1 try at e8ab45f)`)
  })

  it('a needs-review row with no refusal keeps its holds label', () => {
    expect(run(idle({ kind: 'needs-review', holds: ['no CI'] }), none, 'pr').label).toBe('Review: no CI')
  })
})

// docketship#3791: Close PR on a spent red PR row is an action the row carries, so pressing it closes the PR.
describe('a spent red PR row', () => {
  const state: RowState = { kind: 'idle', facts: { kind: 'red', why: ['checks'], failing: [{ name: 'unit' }] } as Facts, t3: 'ok' }
  const p = present(state, none, DEFAULT_REPO_POLICY, { kind: 'pr', closesIssue: false, decision: { fixNote: '3 Fix launches spent' } })
  it('offers Close PR as an action and as a card option', () => {
    expect(p.actions.map((a) => a.op)).toContain('close-pr')
    expect(p.decision?.options.map((o) => o.op)).toContain('close-pr')
  })
  it('carries an action for every op its card offers', () => {
    const offered = p.actions.map((a) => a.op)
    expect((p.decision?.options ?? []).filter((o) => !offered.includes(o.op))).toEqual([])
  })
})

// docketship#426: a draft PR row names its author and the days since the last push; a stale draft by someone else asks the owner.
describe('draft PR row (#426)', () => {
  it('names the author and days in the waiting row', () => {
    expect(run(idle({ kind: 'draft', by: 'reviewer-a', days: 3 }), none, 'pr')).toMatchObject({ section: 'waiting', label: 'Draft PR by reviewer-a, 3 days' })
    expect(run(idle({ kind: 'draft', by: 'reviewer-a', days: 1 }), none, 'pr')).toMatchObject({ label: 'Draft PR by reviewer-a, 1 day' })
    expect(run(idle({ kind: 'draft', days: 2 }), none, 'pr')).toMatchObject({ label: 'Draft PR, 2 days' })
    expect(run(idle({ kind: 'draft', by: 'reviewer-a' }), none, 'pr')).toMatchObject({ label: 'Draft PR by reviewer-a' })
    expect(ops(idle({ kind: 'draft', by: 'reviewer-a', days: 3 }), none, 'pr')).toEqual(['thread-on-this', 'open-pr'])
  })

  it('moves a stale draft to Needs you with Open PR first and the same label', () => {
    const stale = idle({ kind: 'draft', by: 'reviewer-a', days: 30, stale: true })
    expect(run(stale, none, 'pr')).toMatchObject({ section: 'needs-you', need: 'review', primary: 'open-pr', label: 'Draft PR by reviewer-a, 30 days' })
    expect(ops(stale, none, 'pr')).toEqual(['thread-on-this', 'discuss', 'open-pr'])
  })
})
