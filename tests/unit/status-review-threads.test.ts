// docketship#316: the daily status review compares agent threads with their rows and lists each mismatch with the repair it would make. Pure: the test builds hub state and calls `reviewStalls`.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { reviewStalls, type StatusReviewInput, type StatusReviewRow } from '../../src/core/status-review.ts'
import type { AutomationRecord, IssueFacts, LaunchRecord, SubjectKey, ThreadFacts } from '../../src/core/model.ts'
import { threadIdFor } from '../../src/core/work.ts'
import { startedLaunches } from '../../packages/hub/src/launch-lists.ts'
import { issue, iso, message, MIN, pr, REPO, run, thread } from '../helpers/runtime-fixtures.ts'

const NOW = new Date(iso(0))
const DAY = 24 * 60 * MIN

const storyKey = (n: number): SubjectKey => `story:${REPO}#${n}`
const prKey = (n: number): SubjectKey => `pr:${REPO}#${n}`
const story = (n: number, over: Partial<IssueFacts> = {}): IssueFacts => issue({ key: storyKey(n), number: n, url: `https://github.com/${REPO}/issues/${n}`, ...over })
const closed = (n: number, over: Partial<IssueFacts> = {}): IssueFacts => story(n, { state: 'closed', stateReason: 'completed', closedAt: iso(-30 * MIN), ...over })

/** A thread no owner touched: docketship launched it, no user message, opened or visited a day ago, every run over. */
const quietThread = (subject: SubjectKey, tag: string, over: Partial<ThreadFacts> = {}): ThreadFacts =>
  thread({ threadId: threadIdFor(subject, `${tag.padEnd(8, '0')}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`), ownerTyped: false, serverUserMessages: [], openedAt: null, lastVisitedAt: iso(-2 * DAY), ...over })

const launchOf = (t: ThreadFacts, subject: SubjectKey, over: Partial<LaunchRecord> = {}): LaunchRecord => ({
  threadId: t.threadId, subjectKey: subject, kind: 'start', commandId: `c-${t.threadId}`, attempts: 1, branch: null, createdAt: t.createdAt, attemptedAt: t.createdAt, sentAt: t.createdAt, step: 'thread',
  errorCode: null, errorText: null, dismissedAt: null, autostart: true, ...over,
})

const row = (key: SubjectKey, section: StatusReviewRow['presentation']['section'], state: StatusReviewRow['state'], kind: StatusReviewRow['kind'] = 'story'): StatusReviewRow => ({ key, kind, state, presentation: { section } })
const idleRow = (key: SubjectKey, section: StatusReviewRow['presentation']['section'] = 'ready'): StatusReviewRow => row(key, section, { kind: 'idle', t3: 'ok', facts: { kind: 'ready' } })
const busyRow = (key: SubjectKey, work: Extract<StatusReviewRow['state'], { kind: 'busy' }>['work'], section: StatusReviewRow['presentation']['section'] = 'running'): StatusReviewRow =>
  row(key, section, { kind: 'busy', work, facts: { kind: 'ready' } })

const empty = (over: Partial<StatusReviewInput>): StatusReviewInput => ({ now: NOW, issues: [], prs: [], rows: [], threads: [], launches: [], automation: [], ...over })

/** The fixture of the Done-when: one hub state holding each of the five cases. */
function fixture() {
  // (a) a thread whose story closed, and a thread whose PR merged
  const aStory = closed(40)
  const aThread = quietThread(storyKey(40), 'aaaa0040')
  const aPrThread = quietThread(prKey(41), 'aaaa0041')
  const aPrStory = story(42, { mergedPrs: [41] })
  // (b) an older thread on a story whose row now carries a newer one
  const bOld = quietThread(storyKey(50), 'bbbb0050', { createdAt: iso(-3 * DAY) })
  const bNew = quietThread(storyKey(50), 'bbbb0051', { createdAt: iso(-60 * MIN), runs: [run('running')] })
  // (c) an open row whose thread ended with no outcome
  const cThread = quietThread(storyKey(60), 'cccc0060')
  // (d) an owner step waiting 4 days, and one waiting 2 days
  const dOld = story(70, { parked: ['Which store?'], labels: ['needs-decision'], updatedAt: iso(-4 * DAY) })
  const dNew = story(71, { parked: ['Which port?'], labels: ['needs-decision'], updatedAt: iso(-2 * DAY) })
  // (e) a merged PR whose story keeps an unanswered post-merge bullet; its thread is on a closed story
  const eStory = closed(90, { closedAsks: ['The post-merge run for acme/app#91 at `abc1234` ended `escalated`: what next?'] })
  const eThread = quietThread(storyKey(90), 'eeee0090')
  const threads = [aThread, aPrThread, bOld, bNew, cThread, eThread]
  return {
    threads: { aThread, aPrThread, bOld, bNew, cThread, eThread },
    input: empty({
      issues: [aStory, aPrStory, story(50), story(60), dOld, dNew, eStory],
      threads,
      launches: threads.map((t) => launchOf(t, (t === aPrThread ? prKey(41) : t === eThread ? storyKey(90) : (t.threadId === aThread.threadId ? storyKey(40) : t === bOld || t === bNew ? storyKey(50) : storyKey(60))))),
      rows: [
        idleRow(storyKey(40), 'done'),
        busyRow(storyKey(50), { kind: 'working', thread: { threadId: bNew.threadId }, lastActivityAt: iso(-MIN) }),
        busyRow(storyKey(60), { kind: 'ended', thread: { threadId: cThread.threadId }, ending: { kind: 'silent' }, draining: false }, 'needs-you'),
        idleRow(storyKey(70), 'needs-you'),
        idleRow(storyKey(71), 'needs-you'),
      ],
    }),
  }
}

describe('reviewStalls: threads against rows', () => {
  it('lists one entry per case by subject key and thread id, each with the repair it would make or the owner step that clears it', () => {
    const f = fixture()
    const stalls = reviewStalls(f.input).filter((s) => s.kind !== 'owner-blocker' && s.kind !== 'ready-no-thread')
    expect(stalls.map((s) => [s.kind, s.subject, s.threadId])).toEqual([
      ['thread-outlives-subject', prKey(41), f.threads.aPrThread.threadId],
      ['thread-outlives-subject', storyKey(40), f.threads.aThread.threadId],
      ['thread-superseded', storyKey(50), f.threads.bOld.threadId],
      ['thread-ended-silent', storyKey(60), f.threads.cThread.threadId],
      ['owner-step-waiting', storyKey(70), undefined],
      ['after-merge-step', storyKey(90), f.threads.eThread.threadId],
    ])
    const byKind = Object.fromEntries(stalls.map((s) => [s.kind, s]))
    expect(byKind['thread-outlives-subject']?.repair).toBe('settle')
    expect(byKind['thread-superseded']?.repair).toBe('settle')
    expect(byKind['thread-ended-silent']?.repair).toBe('restart')
    expect(byKind['owner-step-waiting']?.repair).toBeUndefined()
    expect(byKind['owner-step-waiting']?.clears).toContain('https://github.com/acme/app/issues/70')
    expect(byKind['after-merge-step']?.repair).toBeUndefined()
    expect(byKind['after-merge-step']?.clears).toContain('https://github.com/acme/app/issues/90')
  })

  it('lists a thread whose row reads "Stopped without an ending" (missing) the same as a silent one (#314)', () => {
    const f = fixture()
    const rows = f.input.rows.map((r) => (r.key === storyKey(60) ? busyRow(storyKey(60), { kind: 'ended', thread: { threadId: f.threads.cThread.threadId }, ending: { kind: 'missing' }, draining: false }, 'needs-you') : r))
    expect(reviewStalls({ ...f.input, rows }).filter((s) => s.kind === 'thread-ended-silent').map((s) => s.subject)).toEqual([storyKey(60)])
  })

  it('lists the owner step only after it has waited more than 3 days', () => {
    const f = fixture()
    const waits = reviewStalls(f.input).filter((s) => s.kind === 'owner-step-waiting').map((s) => s.subject)
    expect(waits).toEqual([storyKey(70)])
    const exactly = reviewStalls({ ...f.input, issues: [story(71, { parked: ['x'], labels: ['needs-decision'], updatedAt: iso(-3 * DAY) })], rows: [idleRow(storyKey(71), 'needs-you')] })
    expect(exactly.filter((s) => s.kind === 'owner-step-waiting')).toEqual([])
  })

  it('lists the after-merge step as an owner step and does not list its thread for settling', () => {
    const f = fixture()
    const stalls = reviewStalls(f.input)
    const afterMerge = stalls.filter((s) => s.kind === 'after-merge-step')
    expect(afterMerge).toHaveLength(1)
    expect(afterMerge[0]?.repair).toBeUndefined()
    expect(stalls.filter((s) => s.threadId === f.threads.eThread.threadId).map((s) => s.kind)).toEqual(['after-merge-step'])
  })

  it('lists an open story whose merged PR left an unaccepted owner item, and a thread whose last message names an after-merge step', () => {
    const t = quietThread(storyKey(80), 'ffff0080', { messages: [message('m1', 'The PR merged. Still to do after merge: run the migration on the hub.')] })
    const withItem = empty({ issues: [story(81, { mergedPrs: [82], reviewItems: [{ text: 'owner: accept the rollout', referencePath: null }] })], rows: [idleRow(storyKey(81), 'needs-you')] })
    expect(reviewStalls(withItem).map((s) => [s.kind, s.subject])).toEqual([['after-merge-step', storyKey(81)]])
    const withMessage = empty({ issues: [story(80, { mergedPrs: [83] })], threads: [t], launches: [launchOf(t, storyKey(80))], rows: [idleRow(storyKey(80), 'needs-you')] })
    expect(reviewStalls(withMessage).map((s) => [s.kind, s.subject, s.threadId])).toEqual([['after-merge-step', storyKey(80), t.threadId]])
  })

  it('lists a thread whose PR launched a newer thread since, from the record kept per thread', () => {
    const older = quietThread(prKey(41), 'aaaa0041', { createdAt: iso(-3 * DAY) })
    const newer = quietThread(prKey(41), 'aaaa0042', { settledAt: iso(-DAY) })
    const ledger = { launches: [launchOf(newer, prKey(41))], threadLaunches: [older, newer].map((t) => ({ threadId: t.threadId, subjectKey: prKey(41), kind: 'fix' as const, createdAt: t.createdAt, autostart: true as const })) }
    const input = empty({ issues: [closed(42, { mergedPrs: [41] })], threads: [older, newer], launches: startedLaunches(ledger) })
    expect(reviewStalls(input).map((s) => [s.kind, s.threadId])).toEqual([['thread-outlives-subject', older.threadId]])
    // Without the per-thread record nothing proves who started the older thread, so it stays held.
    expect(reviewStalls({ ...input, launches: startedLaunches({ launches: ledger.launches }) })).toEqual([])
    // A per-thread record of the owner's press holds it too.
    const pressed = startedLaunches({ launches: ledger.launches, threadLaunches: ledger.threadLaunches.map(({ autostart: _autostart, ...rest }) => rest) })
    expect(reviewStalls({ ...input, launches: pressed })).toEqual([])
  })

  describe('a closed story whose link to its PR still reads open', () => {
    const link = { repo: REPO, number: 41, url: `https://github.com/${REPO}/pull/41` }
    const stale = (over: Partial<ThreadFacts> = {}, issueOver: Partial<IssueFacts> = {}) => {
      const t = quietThread(prKey(41), 'aaaa0041', over)
      return { t, input: empty({ issues: [closed(42, { closingPrs: [link], ...issueOver })], threads: [t], launches: [launchOf(t, prKey(41))] }) }
    }

    it('lists the thread of the PR when no open PR of the snapshot is that PR', () => {
      const { t, input } = stale()
      expect(reviewStalls(input).map((s) => [s.kind, s.subject, s.threadId])).toEqual([['thread-outlives-subject', prKey(41), t.threadId]])
    })

    it('lists nothing while the PR is open', () => {
      const { input } = stale()
      expect(reviewStalls({ ...input, prs: [pr({ key: prKey(41), number: 41 })] })).toEqual([])
    })

    it('lists nothing while the story is open', () => {
      const { input } = stale({}, { state: 'open', stateReason: null, closedAt: null })
      expect(reviewStalls(input)).toEqual([])
    })

    it('keeps a thread that names an after-merge step as an owner step', () => {
      const { t, input } = stale({ messages: [message('m1', 'The PR merged. Still to do after merge: run the migration on the hub.')] })
      expect(reviewStalls(input).map((s) => [s.kind, s.threadId, s.repair])).toEqual([['after-merge-step', t.threadId, undefined]])
    })
  })

  describe('never lists a thread with a repair', () => {
    const subject = storyKey(40)
    const base = (over: Partial<ThreadFacts>, launchOver: Partial<LaunchRecord> = {}, automation: AutomationRecord[] = []) => {
      const t = quietThread(subject, 'aaaa0040', over)
      return empty({ issues: [closed(40)], threads: [t], launches: [launchOf(t, subject, launchOver)], automation, rows: [idleRow(subject, 'done')] })
    }
    const repairs = (input: StatusReviewInput) => reviewStalls(input).filter((s) => s.repair !== undefined)

    it('lists the control: a quiet thread of a closed story', () => {
      expect(repairs(base({})).map((s) => s.kind)).toEqual(['thread-outlives-subject'])
    })

    it.each<[string, Partial<ThreadFacts>, Partial<LaunchRecord>?]>([
      ['a pinned thread', { pinnedAt: iso(-DAY) }],
      ['a "do not settle" thread', { autoSettleDisabledAt: iso(-DAY) }],
      ['a running thread', { runs: [run('running')] }],
      ['a thread with a streaming message', { messages: [message('m1', 'working', { streaming: true })] }],
      ['a thread with an open question', { openUserInput: 'Which colour?' }],
      ['a thread the owner typed in', { ownerTyped: true }],
      ['a thread whose server-sent user message no docketship record names (a picker reply)', { serverUserMessages: ['reply-1'] }],
      ['a thread the owner started', {}, { autostart: undefined }],
      ['a thread whose facts are unreadable (owner typing unknown)', { ownerTyped: undefined }],
      ['a thread whose facts are unreadable (server-sent messages not listed)', { serverUserMessages: undefined }],
      ['a thread read from a failed environment', { lastGoodAt: iso(-DAY) }],
      ['a thread the owner opened an hour ago', { openedAt: iso(-60 * MIN) }],
      ['a thread the owner opened or visited, with the open time unread', { openedAt: undefined }],
    ])('%s', (_name, over, launchOver) => {
      expect(repairs(base(over, launchOver))).toEqual([])
    })

    it('a thread with no launch record', () => {
      const t = quietThread(subject, 'aaaa0040')
      expect(repairs(empty({ issues: [closed(40)], threads: [t], launches: [], rows: [idleRow(subject, 'done')] }))).toEqual([])
    })

    it('a settled, archived or deleted thread', () => {
      for (const over of [{ settledAt: iso(-DAY) }, { archivedAt: iso(-DAY) }, { deletedAt: iso(-DAY) }]) expect(repairs(base(over))).toEqual([])
    })

    it('a thread whose story has an open PR naming it', () => {
      const input = base({})
      const open = { key: prKey(99), repo: REPO, number: 99, headRef: 'story/40-x', closes: [subject] }
      expect(repairs({ ...input, prs: [open as unknown as StatusReviewInput['prs'][number]] })).toEqual([])
    })

    it('a superseded or silent entry for a held thread', () => {
      const f = fixture()
      const held = f.input.threads?.map((t) => (t.threadId === f.threads.bOld.threadId || t.threadId === f.threads.cThread.threadId ? { ...t, pinnedAt: iso(-DAY) } : t))
      const kinds = reviewStalls({ ...f.input, threads: held }).map((s) => s.kind)
      expect(kinds).not.toContain('thread-superseded')
      expect(kinds).not.toContain('thread-ended-silent')
    })
  })

  it('lists a server-sent message that a docketship record names as the hub speaking, not the owner', () => {
    const subject = storyKey(40)
    const t = quietThread(subject, 'aaaa0040', { serverUserMessages: ['nudge-1'] })
    const record: AutomationRecord = { threadId: t.threadId, rule: 'nudge', key: null, value: null, at: iso(-DAY), messageId: 'nudge-1' } as AutomationRecord
    const input = empty({ issues: [closed(40)], threads: [t], launches: [launchOf(t, subject)], automation: [record], rows: [idleRow(subject, 'done')] })
    expect(reviewStalls(input).map((s) => s.kind)).toEqual(['thread-outlives-subject'])
  })

  it('reads the input and writes none: a frozen input lists the same entries, and a missing thread list lists no thread entry', () => {
    const f = fixture()
    const frozen = structuredClone(f.input)
    const deep = (value: unknown): void => {
      if (typeof value !== 'object' || value === null) return
      for (const child of Object.values(value)) deep(child)
      Object.freeze(value)
    }
    deep(frozen)
    expect(reviewStalls(frozen)).toEqual(reviewStalls(f.input))
    const { threads: _t, launches: _l, automation: _a, ...noThreads } = f.input
    const kinds = reviewStalls(noThreads).map((s) => s.kind)
    expect(kinds.filter((k) => k.startsWith('thread-'))).toEqual([])
  })
})

describe('the review sends nothing', () => {
  // The review's modules take no settle, launch or GitHub-write dependency: a module that imports none cannot send one.
  const FILES = ['src/core/status-review.ts', 'src/core/status-review-threads.ts', 'src/core/status-review-setting.ts', 'packages/hub/src/status-review.ts', 'packages/hub/src/status-review-service.ts']
  it.each(FILES)('%s imports no settle, launch or GitHub-write module', (file) => {
    const imports = [...readFileSync(file, 'utf8').matchAll(/from '([^']+)'/g)].map((m) => m[1] ?? '')
    expect(imports.filter((spec) => /settle|launch|github-writes|adapters/.test(spec))).toEqual([])
  })
})
