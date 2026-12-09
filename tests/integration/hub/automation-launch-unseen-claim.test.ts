// docketship#5376: a thread started by hand files a story (often a bug), marks it `active` with `issue-status`, and builds the fix. The hub has no launch for that story, so its row reads
// "marked active, no live thread", and the retry rule (#839) started a second thread on it 16 s after filing (#5372) and 15 min after filing (#5321). A `cleanup` also picked #5372 while it
// had no epic yet. The `active` marker on a story the hub never launched is a claim by a thread the hub cannot see; it lapses after 24 h with no issue update, as `agent-in-progress` does.
// No test spawns `gh` or reaches T3: the launch verb is recorded.
import { describe, expect, it } from 'vitest'
import { withRowFeed } from '../../helpers/hub-row-feed.js'
import { createLaunchRunner } from '../../../packages/hub/src/automation-launch.ts'
import { deriveRows } from '../../../src/core/derive.js'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type IssueFacts, type LaunchRecord, type Marker, type RepoPolicy, type Row } from '../../../src/core/model.js'
import { createEffectClaims } from '../../../src/state/effect-claims.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { issueFacts } from '../../helpers/row-feed.js'

const NOW = new Date('2026-12-04T14:57:36.000Z')
const REPO = 'acme/widgets'
const STORY = `story:${REPO}#7`
const EPIC = `epic:${REPO}#1`
const AUTOSTART: Partial<RepoPolicy> = { autostart: { max: 3, labels: [] } }
const ago = (seconds: number): string => new Date(NOW.getTime() - seconds * 1000).toISOString()
const ACTIVE: Marker = { status: 'active', rawStatus: 'active', reason: null, until: null, confirmedAt: null }

/** The bug a hand-started thread filed 16 s ago and marked active 14 s ago. */
const filedBug = (over: Partial<IssueFacts> = {}): IssueFacts =>
  issueFacts(REPO, 7, { labels: ['bug', 'tier:broken'], createdAt: ago(16), updatedAt: ago(14), marker: ACTIVE, epic: EPIC, ...over })

function rig(world: { issues: IssueFacts[]; launches?: LaunchRecord[] }) {
  const state = { issues: world.issues, automation: [] as AutomationRecord[] }
  const launched: Array<{ key: string; op: string }> = []
  let ids = 0
  let clock = NOW
  const policy = () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, ...AUTOSTART } } }) as never
  const ledger = () => ({ launches: [...(world.launches ?? [])], snoozes: [], automation: [...state.automation], adopted: {} })
  const github = () => ({ issues: state.issues, prs: [], envs: [], problem: null })
  const runner = createLaunchRunner({
    sources: withRowFeed({
      github, threads: () => [], ledger, policy,
      startQueue: () => [], autostartRepos: () => null, disabledRepos: () => [], threadLimitPrefs: () => ({}), autostartLaunches: () => [], settle: async () => undefined,
    }, () => clock),
    holds: async () => true,
    launch: async (key, op) => {
      launched.push({ key, op })
      return { queued: false }
    },
    admits: async () => undefined,
    startNow: async () => undefined,
    effects: createEffectClaims({ store: createMemoryStateStore(), holder: 'hub', warn: () => undefined, now: () => clock }),
    machine: 'beta',
    maxThreads: 4,
    now: () => clock,
    automation: { record: async (_id, record) => void state.automation.push(record), mark: async () => undefined },
    newId: () => `id-${(ids += 1)}`,
  })
  const row = (key: string): Row | undefined => deriveRows({ github: github(), t3: { threads: [], problem: null }, ledger: ledger(), policy: policy() }, clock).rows.find((r) => r.key === key)
  return {
    runner, state, launched, row,
    advance: (seconds: number) => void (clock = new Date(clock.getTime() + seconds * 1000)),
    retries: () => state.automation.filter((a) => a.rule === 'retry').map((a) => a.key),
  }
}

describe('docketship#5376: an active story the hub never launched is claimed by the thread that marked it', () => {
  it('launches nothing on a bug whose status reads active 16 s after filing', async () => {
    const r = rig({ issues: [filedBug()] })
    // The row reads as the retry rule sees it: marked active, no live thread.
    expect(r.row(STORY)?.state).toMatchObject({ kind: 'idle', facts: { kind: 'needs-owner', need: 'stopped' } })
    await r.runner.pass()
    expect(r.launched).toEqual([])
    expect(r.retries()).toEqual([])
  })

  it('launches nothing for a claim written before the hub derived the row, as the row appears without an epic and then gains one', async () => {
    const r = rig({ issues: [] })
    await r.runner.pass()
    expect(r.row(STORY)).toBeUndefined()
    // The issue arrives already marked active and with no epic yet: a data finding, the cleanup's section.
    r.state.issues = [filedBug({ epic: null, dataFindings: [{ code: 'no-epic', text: 'no epic' }] })]
    expect(r.row(STORY)?.presentation.section).toBe('tidy')
    r.advance(2)
    await r.runner.pass()
    r.state.issues = [filedBug()]
    r.advance(4)
    await r.runner.pass()
    expect(r.launched).toEqual([])
    expect(r.retries()).toEqual([])
  })

  it('retries the story once its issue has been quiet for 24 h, as #839 does for a lost thread', async () => {
    const r = rig({ issues: [filedBug({ createdAt: ago(25 * 3600), updatedAt: ago(24 * 3600 + 60) })] })
    await r.runner.pass()
    expect(r.launched).toEqual([{ key: STORY, op: 'start' }])
    expect(r.retries()).toEqual([STORY])
  })

  it('still retries at once a story the hub launched, whose thread the row no longer shows', async () => {
    // A dismissed launch is off the row, so the row reads "marked active, no live thread", but the hub did start a thread on the story.
    const launch = { threadId: 'thr-old', subjectKey: STORY, kind: 'start', commandId: null, attempts: 1, branch: null, args: {}, createdAt: ago(600), attemptedAt: ago(600), sentAt: ago(600), step: 'sent', errorCode: null, errorText: null, dismissedAt: ago(500) } as unknown as LaunchRecord
    const r = rig({ issues: [filedBug()], launches: [launch] })
    expect(r.row(STORY)?.state).toMatchObject({ kind: 'idle', facts: { kind: 'needs-owner', need: 'stopped' } })
    await r.runner.pass()
    expect(r.launched).toEqual([{ key: STORY, op: 'start' }])
  })

  // docketship#5384: the hub launched the story once; later a person hand-started a thread that marked it active. That marker names a thread the hub has no launch for.
  const oldLaunch = { threadId: 'thr-old', subjectKey: STORY, kind: 'start', commandId: null, attempts: 1, branch: null, args: {}, createdAt: ago(7200), attemptedAt: ago(7200), sentAt: ago(7200), step: 'sent', errorCode: null, errorText: null, dismissedAt: ago(7000) } as unknown as LaunchRecord

  it('retries nothing for a story the hub launched once, whose newest active marker names a thread with no hub launch', async () => {
    const r = rig({ issues: [filedBug({ marker: { ...ACTIVE, thread: 'thr-hand' } })], launches: [oldLaunch] })
    expect(r.row(STORY)?.state).toMatchObject({ kind: 'idle', facts: { kind: 'needs-owner', need: 'stopped' } })
    await r.runner.pass()
    expect(r.launched).toEqual([])
    expect(r.retries()).toEqual([])
  })

  it('retries the story once the hand-started thread has left the issue quiet for 24 h', async () => {
    const r = rig({ issues: [filedBug({ marker: { ...ACTIVE, thread: 'thr-hand' }, updatedAt: ago(24 * 3600 + 60) })], launches: [oldLaunch] })
    await r.runner.pass()
    expect(r.launched).toEqual([{ key: STORY, op: 'start' }])
  })

  it('still retries at once when the active marker names the hub launch own thread', async () => {
    const r = rig({ issues: [filedBug({ marker: { ...ACTIVE, thread: 'thr-old' } })], launches: [oldLaunch] })
    await r.runner.pass()
    expect(r.launched).toEqual([{ key: STORY, op: 'start' }])
  })
})
