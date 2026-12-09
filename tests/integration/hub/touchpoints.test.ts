// docketship#3836: `GET /api/touchpoints?since=<iso>` counts, per repo, the open rows where an approved story waits on a person, by class, and files one self-heal story for a class with 3 or more rows.
// Rows are injected (the classes read each row's `presentation`); the first-seen record goes through the real shared prefs set; `gh` is a fake that records its calls.
import type { Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { setOwner } from '../../../src/core/owner.ts'
import { createHubApp } from '../../../packages/hub/src/app.ts'
import { createRowWrites } from '../../../packages/hub/src/row-writes.ts'
import { ownerName } from "../../../src/core/owner.js"
import { readSharedPrefs } from '../../../packages/hub/src/settings-services.ts'
import { DEFAULT_REPO_POLICY, type Facts, type LedgerSnapshot, type RowState } from '../../../src/core/model.js'
import { present } from '../../../src/core/present.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'
import { SELF_HEAL_EPIC } from '../../../src/github-writes/story-epics.js'
import { FakeFilingGh } from '../../helpers/fake-filing-gh.js'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}` }
const REPO = 'acme/app'
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

interface TestRow { key: string; kind: string; repo: string; labels: string[]; closes: string[]; blockedBy?: Array<{ ref: string; state: 'open' | 'closed' }>; state?: RowState; filedAt?: string; updatedAt?: string; fixNote?: string | null; presentation: { section: string; need?: string; label: string; decision?: { tag?: string } } }
let n = 0
const row = (presentation: TestRow['presentation'], extra: Partial<TestRow> = {}): TestRow => {
  n += 1
  return { key: `story:${REPO}#${n}`, kind: 'story', repo: REPO, labels: ['approved'], closes: [], presentation, ...extra }
}
const answer = (label: string): TestRow => row({ section: 'needs-you', need: 'answer', label })
const fix = (label: string, fixNote?: string): TestRow => row({ section: 'needs-you', need: 'fix', label }, fixNote === undefined ? {} : { fixNote })
const SPENT = '3 Fix launches spent'
const spentFix = (): TestRow => fix('Red: checks failing', SPENT)

interface Rig { base: string; filing: FakeFilingGh; gh: string[][]; shared: ReturnType<typeof createMemoryStateStore>; clock: { now: Date } }

async function rig(rows: TestRow[], launches: LedgerSnapshot['launches'] = [], withGh = true): Promise<Rig> {
  const shared = createMemoryStateStore()
  const clock = { now: new Date('2026-11-19T10:00:00.000Z') }
  // #4312: the story files through `fileStory`, so the fake answers the epic search, the related lookup and the Related patch; the self-heal epic is open.
  const filing = new FakeFilingGh('docketship/docketship')
  filing.seedEpic(SELF_HEAL_EPIC.title)
  const gh = filing.calls
  const fakeGh = filing.port
  const writes = createRowWrites({ store: shared, now: () => clock.now, warn: () => undefined, host: 'hub-test' })
  const app = createHubApp({
    token: TOKEN,
    version: '1',
    allowCommands: true,
    rows: { now: () => clock.now, writes, ledger: () => ({ launches, adopted: [], snoozes: [], automation: [] }) as unknown as LedgerSnapshot },
    settings: { readPrefs: () => readSharedPrefs(shared) },
    touchpoints: { rows: async () => rows, ...(withGh ? { gh: fakeGh } : {}) },
  })
  const { server, base } = await listenHub(app)
  cleanups.push(async () => {
    await app.teardown()
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); (server as Server).closeAllConnections() })
  })
  return { base, filing, gh, shared, clock }
}

const get = async (r: Rig, query = ''): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${r.base}/api/touchpoints${query}`, { headers: auth })
  return { status: res.status, body: await res.json() }
}

describe('GET /api/touchpoints', () => {
  it('counts open rows by class per repo with a total, for stories that carry approved or started under autostart', async () => {
    const rows = [
      answer('Owner-only: spend. Raise the budget?'),
      answer(`${ownerName()}-only: irreversible. Delete the table?`),
      answer('Owner-only: spend. Another one?'),
      answer('Which name do you want?'),
      fix('Red: checks failing', SPENT),
      fix('Red: merge conflict'),
      row({ section: 'needs-you', need: 'review', label: 'Review' }),
      row({ section: 'needs-you', need: 'approve', label: 'Approve?' }),
      row({ section: 'held', label: `Held by ${ownerName()} since Mon` }),
      row({ section: 'held', label: 'Held: filed by @stranger, waiting for a trusted login to add approved' }),
      row({ section: 'held', label: 'Waiting on Dana Reviewer' }),
      row({ section: 'ready', label: 'Ready' }),
      // Not counted: no approved label and no autostart launch.
      answer('Owner-only: spend. Not approved'),
      // A PR row of an approved story counts.
      row({ section: 'needs-you', need: 'fix', label: 'Red: checks failing' }, { kind: 'pr', key: 'pr:acme/app#50', labels: [], closes: [`${REPO}#999`], fixNote: SPENT }),
    ]
    rows[12] = { ...rows[12]!, labels: [] }
    const approvedStory = row({ section: 'ready', label: 'Ready' }, { key: `story:${REPO}#999` })
    const autostarted = row({ section: 'needs-you', need: 'review', label: 'Review' }, { labels: [] })
    const r = await rig([...rows, approvedStory, autostarted], [{ subjectKey: autostarted.key, autostart: true } as never])
    const { status, body } = await get(r)
    expect(status).toBe(200)
    expect(body.repos[REPO].classes).toEqual({
      'brief-defect': 0,
      'owner-only:spend': 2,
      'owner-only:irreversible': 1,
      'answer:not-owner-only': 1,
      'fix-exhausted': 2,
      'fix:other': 1,
      review: 2,
      approve: 1,
      'hold:owner': 1,
      'hold:untrusted-author': 1,
      'external-reviewer': 1,
    })
    expect(body.repos[REPO].total).toBe(13)
    expect(body.total).toBe(13)
  })

  it('counts a red PR row under fix-exhausted only when its Fix note says the cap is spent, and under fix:other otherwise, never under both (docketship#3865)', async () => {
    const rows = [
      fix('Red: checks failing', '3 Fix launches spent'),
      fix('Red: checks failing', 'Fix thread failed: T3 refused the launch'),
      fix('Red: checks failing'),
      fix('Red: checks failing', ''),
    ]
    const { body } = await get(await rig(rows))
    const classes = body.repos[REPO].classes
    expect(classes['fix-exhausted']).toBe(1)
    expect(classes['fix:other']).toBe(3)
    expect(body.repos[REPO].total).toBe(4)
  })

  it('counts a red row with a spent Fix note under fix-exhausted whatever its red label reads, and a red row with no note under fix:other (docketship#4332)', async () => {
    const rows = [
      fix('Red since the merge ask: checks failing', SPENT),
      fix('Red: status docketship/done-when pending', 'Fix settled with no push'),
      fix('Red: status docketship/done-when pending', 'Fix attempts: 3 of 3'),
      fix('Red since the merge ask: checks failing'),
      fix('Red: status docketship/done-when pending'),
    ]
    const { body } = await get(await rig(rows))
    const classes = body.repos[REPO].classes
    expect(classes['fix-exhausted']).toBe(3)
    expect(classes['fix:other']).toBe(2)
    expect(body.repos[REPO].total).toBe(5)
  })

  it('counts a done-claimed story held for the owner under an owner class, not review (docketship#4321)', async () => {
    const held = (hold: string): TestRow => row({ section: 'needs-you', need: 'review', label: 'Thread says done' }, {
      state: { kind: 'idle', t3: 'ok', facts: { kind: 'needs-owner', need: 'done-claimed', detail: `the last build thread ended as finished; held for ${ownerName()}: ${hold}` } },
    })
    const rows = [
      held('the story has an unaccepted owner: Done-when item'),
      held('the story has an unaccepted owner: Done-when item'),
      held('the story scope risk is high'),
      held('the story carries the merge_hold label db'),
      // A Says-done card whose thread is still unsettled stays review.
      row({ section: 'needs-you', need: 'review', label: 'Says done' }),
    ]
    const { body } = await get(await rig(rows))
    expect(body.repos[REPO].classes).toEqual({ 'brief-defect': 0, 'owner-only:owner-done-when': 2, 'hold:owner': 2, review: 1 })
  })

  // docketship#4335: prediction#2757 sat on "Says done" (class review) while its owner-only pr-review question waited behind it. Once the done claim settles, the row presents the question.
  it('counts a needs-owner story under its owner-only class once its done claim settles, and under review while the claim sits unsettled (docketship#4335)', async () => {
    const facts: Facts = { kind: 'needs-owner', need: 'answer', detail: 'Owner-only: pr-review. Review the pull request that closes this story?' }
    const rowOf = (state: RowState): TestRow => row(present(state, { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false }, DEFAULT_REPO_POLICY, { kind: 'story' }) as TestRow['presentation'], { state })
    const unsettled = rowOf({ kind: 'busy', facts, work: { kind: 'ended', thread: { threadId: 't1' }, ending: { kind: 'claims-done' }, draining: false } })
    const settled = rowOf({ kind: 'idle', facts, t3: 'ok' })
    expect(unsettled.presentation.label).toBe('Says done')
    expect((await get(await rig([unsettled]))).body.repos[REPO].classes).toMatchObject({ review: 1 })
    const { body } = await get(await rig([settled]))
    expect(body.repos[REPO].classes['owner-only:pr-review']).toBe(1)
    expect(body.repos[REPO].classes.review).toBeUndefined()
  })

  it('counts a held PR under hold:owner when every hold is a merge_hold list hold, and under review when any hold is not (docketship#4321)', async () => {
    const pr = (holds: string[]): TestRow => row({ section: 'needs-you', need: 'review', label: `Review: ${holds.join('; ')}` }, {
      kind: 'pr', key: `pr:${REPO}#${700 + n}`, labels: [], closes: [`${REPO}#999`],
      state: { kind: 'idle', t3: 'ok', facts: { kind: 'needs-review', holds } },
    })
    const rows = [
      row({ section: 'ready', label: 'Ready' }, { key: `story:${REPO}#999` }),
      pr(['touches services/releases/migrations/**']),
      pr(['touches **/*.sql', 'hold: ^release', 'story label db']),
      pr(['file list truncated']),
      pr(['file list truncated', 'touches **/*.sql']),
      pr(['ai review pending']),
    ]
    const { body } = await get(await rig(rows))
    expect(body.repos[REPO].classes).toEqual({ 'brief-defect': 0, 'hold:owner': 2, review: 3 })
  })

  it('counts a red PR row whose three Fix attempts ended or whose last Fix ended with no push as spent', async () => {
    const rows = [fix('Red: checks failing', 'Fix attempts: no push; no push; no push'), fix('Red: checks failing', 'Fix settled with no push')]
    const { body } = await get(await rig(rows))
    expect(body.repos[REPO].classes['fix-exhausted']).toBe(2)
    expect(body.repos[REPO].classes['fix:other'] ?? 0).toBe(0)
  })

  it('files no self-heal story for 3 red rows whose Fix never started', async () => {
    const r = await rig([fix('Red: checks failing'), fix('Red: checks failing', 'Fix thread failed: x'), fix('Red: checks failing', 'Fix thread is not listed in T3')])
    const { body } = await get(r)
    expect(body.repos[REPO].classes['fix-exhausted'] ?? 0).toBe(0)
    expect(body.repos[REPO].selfHeal).toEqual([{ class: 'fix:other', story: 'https://github.com/docketship/docketship/issues/900' }])
  })

  it('counts a row that entered its class before since while it is open, and stores firstSeen so a later snapshot compares', async () => {
    const r = await rig([row({ section: 'needs-you', need: 'review', label: 'Review' })])
    const first = await get(r, '?since=2026-11-19T00:00:00.000Z')
    expect(first.body.repos[REPO].classes.review).toBe(1)
    expect(first.body.repos[REPO].firstSeen).toEqual({ review: '2026-11-19T10:00:00.000Z' })
    expect(first.body.repos[REPO].newSince).toEqual(['review'])
    r.clock.now = new Date('2026-11-20T10:00:00.000Z')
    const later = await get(r, '?since=2026-11-20T00:00:00.000Z')
    expect(later.body.repos[REPO].classes.review).toBe(1)
    expect(later.body.repos[REPO].firstSeen).toEqual({ review: '2026-11-19T10:00:00.000Z' })
    expect(later.body.repos[REPO].newSince).toEqual([])
    expect((await readSharedPrefs(r.shared))['touchpoints:first-seen']).toBe(JSON.stringify({ [REPO]: { review: '2026-11-19T10:00:00.000Z' } }))
  })

  it('rejects a since that is not an ISO time', async () => {
    const r = await rig([])
    expect((await get(r, '?since=yesterday')).status).toBe(400)
  })

  it('files one self-heal story for a non-owner-only class with 3 rows, and no second one while it is open', async () => {
    const r = await rig([spentFix(), spentFix(), spentFix(), answer('Owner-only: spend. a'), answer('Owner-only: spend. b'), answer('Owner-only: spend. c')])
    const first = await get(r)
    const creates = () => r.gh.filter((args) => args[0] === 'issue' && args[1] === 'create')
    expect(creates()).toHaveLength(1)
    expect(creates()[0]).toEqual(expect.arrayContaining(['--repo', 'docketship/docketship', '--label', 'self-heal']))
    expect(first.body.repos[REPO].selfHeal).toEqual([{ class: 'fix-exhausted', story: 'https://github.com/docketship/docketship/issues/900' }])
    const second = await get(r)
    expect(creates()).toHaveLength(1)
    expect(second.body.repos[REPO].selfHeal).toEqual([{ class: 'fix-exhausted', story: 'https://github.com/docketship/docketship/issues/900' }])
  })

  // #4312: the story files through `fileStory`, so it is a sub-issue of the self-heal epic and carries a Related section.
  it('files the self-heal story under the self-heal epic with a Related section, and creates no epic', async () => {
    const r = await rig([spentFix(), spentFix(), spentFix()])
    await get(r)
    const [story] = r.filing.issues
    expect(r.filing.creates()).toHaveLength(1)
    expect(story?.parent).toBe(r.filing.epics[0]?.number)
    expect(story?.body).toMatch(/\n## Related\n/)
  })

  it('lists the class as would-file under dryRun=true and makes no gh call, while the same rows without the flag still file once', async () => {
    const r = await rig([spentFix(), spentFix(), spentFix()])
    const dry = await get(r, '?dryRun=true')
    expect(dry.status).toBe(200)
    expect(dry.body.repos[REPO].selfHeal).toEqual([{ class: 'fix-exhausted', story: null, wouldFile: true }])
    expect(r.gh).toEqual([])
    const live = await get(r)
    expect(r.gh.filter((args) => args[0] === 'issue' && args[1] === 'create')).toHaveLength(1)
    expect(live.body.repos[REPO].selfHeal).toEqual([{ class: 'fix-exhausted', story: 'https://github.com/docketship/docketship/issues/900' }])
  })

  it('rejects a dryRun that is not true or false', async () => {
    const r = await rig([])
    expect((await get(r, '?dryRun=maybe')).status).toBe(400)
  })

  it('files nothing for 2 rows, for approve, or for owner-only', async () => {
    const r = await rig([spentFix(), spentFix(), ...[1, 2, 3].map(() => row({ section: 'needs-you', need: 'approve', label: 'Approve?' }))])
    await get(r)
    expect(r.gh).toEqual([])
  })

  it('files nothing for 3 holds the owner placed or 3 waits on a named reviewer', async () => {
    const holds = [1, 2, 3].map(() => row({ section: 'held', label: 'Held: on-hold label' }))
    const reviewers = [1, 2, 3].map(() => row({ section: 'waiting', label: 'Waiting on kiya-Rah' }))
    const r = await rig([...holds, ...reviewers])
    const body = (await get(r)).body
    expect(body.repos[REPO].classes['hold:owner']).toBe(3)
    expect(body.repos[REPO].classes['external-reviewer']).toBe(3)
    expect(body.repos[REPO].selfHeal).toEqual([])
    expect(r.gh).toEqual([])
  })

  it('reports a due class with story null when the hub has no gh', async () => {
    const r = await rig([1, 2, 3].map(() => row({ section: 'needs-you', need: 'review', label: 'Review' })), [], false)
    expect((await get(r)).body.repos[REPO].selfHeal).toEqual([{ class: 'review', story: null }])
  })

  it('counts a stalled root blocker once under root-blocker with holds, and leaves out the rows it holds (docketship#3879)', async () => {
    const OLD = '2026-11-17T10:00:00.000Z'
    const at = (n: number) => `${REPO}#${n}`
    const blocked: RowState = { kind: 'idle', t3: 'ok', facts: { kind: 'blocked', refs: [] } }
    const approve: RowState = { kind: 'idle', t3: 'ok', facts: { kind: 'needs-owner', need: 'approve', detail: '' } }
    const a = row({ section: 'waiting', label: 'Blocked on #2' }, { key: `story:${at(1)}`, blockedBy: [{ ref: at(2), state: 'open' }], state: blocked, updatedAt: OLD })
    const b = row({ section: 'waiting', label: 'Blocked on #3' }, { key: `story:${at(2)}`, blockedBy: [{ ref: at(3), state: 'open' }], state: blocked, updatedAt: OLD })
    const c = row({ section: 'needs-you', need: 'approve', label: 'Approve?' }, { key: `story:${at(3)}`, blockedBy: [], state: approve, updatedAt: OLD })
    const body = (await get(await rig([a, b, c]))).body
    expect(body.repos[REPO].classes).toEqual({ 'brief-defect': 0, 'root-blocker': 1 })
    expect(body.repos[REPO].rootBlockers).toEqual([{ key: `story:${at(3)}`, holds: 2, held: [`story:${at(1)}`, `story:${at(2)}`] }])
    expect(body.repos[REPO].total).toBe(1)
    expect(body.repos[REPO].selfHeal).toEqual([])
  })

  it('does not self-heal root-blocker at 3 or more roots', async () => {
    const OLD = '2026-11-17T10:00:00.000Z'
    const blocked: RowState = { kind: 'idle', t3: 'ok', facts: { kind: 'blocked', refs: [] } }
    const approve: RowState = { kind: 'idle', t3: 'ok', facts: { kind: 'needs-owner', need: 'approve', detail: '' } }
    const rows = [10, 20, 30].flatMap((n) => [
      row({ section: 'waiting', label: 'Blocked' }, { key: `story:${REPO}#${n}`, blockedBy: [{ ref: `${REPO}#${n + 1}`, state: 'open' }], state: blocked, updatedAt: OLD }),
      row({ section: 'needs-you', need: 'approve', label: 'Approve?' }, { key: `story:${REPO}#${n + 1}`, blockedBy: [], state: approve, updatedAt: OLD }),
    ])
    const r = await rig(rows)
    const body = (await get(r)).body
    expect(body.repos[REPO].classes['root-blocker']).toBe(3)
    expect(body.repos[REPO].selfHeal).toEqual([])
    expect(r.gh).toEqual([])
  })

  // reqts/answer-pass-reads-tag.md: prediction#764. The thread tagged its question `architecture`; the page's label carries no owner prefix, so the class read `answer:not-owner-only` and counted toward a self-heal story.
  it('counts an answer card whose decision tag is an owner-only class as owner-only, whatever its label says', async () => {
    const tagged = (tag: string): TestRow => row({ section: 'needs-you', need: 'answer', label: 'Asking: Create a key pair, a firewall rule and an IAM role in the dev AWS account. Yes, create them?', decision: { tag } })
    const { body } = await get(await rig([tagged('architecture'), tagged('physics'), answer('Asking: Which name do you want?')]))
    expect(body.repos[REPO].classes).toMatchObject({ 'owner-only:architecture': 1, 'answer:not-owner-only': 2 })
  })

  // docketship#3863: a prediction story asks "Can the owner write a workspace-scoped Anthropic key into the dev bot's secret now?". The label has no `Owner-only:` prefix and no tag; the card's why line (`ownerClassWhy`) reads the text through `ownerOnlyMatch` and names `secret`, so the count reads the text the same way.
  it('counts an answer card whose question text falls under an owner-only class as owner-only, with no prefix and no tag', async () => {
    const { body } = await get(await rig([answer("Can the owner write a workspace-scoped Anthropic key into the dev bot's secret now?")]))
    expect(body.repos[REPO].classes['owner-only:secret']).toBe(1)
    expect(body.repos[REPO].classes['answer:not-owner-only']).toBeUndefined()
  })

  it('counts an answer card that names no owner-only class as not-owner-only, and files one self-heal story for three of them', async () => {
    const r = await rig([1, 2, 3].map((i) => answer(`Which of the two caps should the builder use? (${i})`)))
    const { body } = await get(r)
    expect(body.repos[REPO].classes['answer:not-owner-only']).toBe(3)
    expect(body.repos[REPO].selfHeal).toHaveLength(1)
    expect(r.gh.filter((a) => a[0] === 'issue' && a[1] === 'create')).toHaveLength(1)
  })

  it('classifies the overnight review\'s mislabelled rows (docketship#3915 change 7)', async () => {
    const previous = setOwner({ login: 'example-owner', name: 'Sam Owner' })
    try {
      const rows = [
        // A thread question carries the page's `Asking: ` prefix; the owner prefix follows it.
        answer('Asking: Owner-only: physical-action'),
        answer('Asking: Owner-only: spec-approval'),
        // The owner's first name opens the label while `ownerName()` returns the full name.
        answer('Sam-only: irreversible'),
        answer('Asking: Sam-only: executive'),
        // A question with no owner prefix stays not-owner-only, with or without `Asking: `.
        answer('Asking: Which name do you want?'),
        // A wait on checks names no person.
        row({ section: 'waiting', label: 'Waiting on checks: build in progress' }),
        row({ section: 'held', label: 'Waiting on checks: build in progress' }),
        // A person's name stays an external reviewer.
        row({ section: 'waiting', label: 'Waiting on @dana-reviewer: domain-reviewed label' }),
        // A thread's marker text is not a hold the owner placed.
        row({ section: 'held', label: 'Held: WAITING ON PERSON @dana-reviewer' }),
        row({ section: 'held', label: 'Held: WAITING ON UNTIL 2026-11-30' }),
        // The owner's own holds stay hold:owner.
        row({ section: 'held', label: 'Held by example-owner since Mon' }),
        row({ section: 'held', label: 'Held: on-hold label' }),
      ]
      const { body } = await get(await rig(rows))
      expect(body.repos[REPO].classes).toEqual({
        'brief-defect': 0,
        'owner-only:physical-action': 1,
        'owner-only:spec-approval': 1,
        'owner-only:irreversible': 1,
        'owner-only:executive': 1,
        'answer:not-owner-only': 1,
        'external-reviewer': 3,
        'hold:owner': 2,
      })
    } finally {
      setOwner(previous)
    }
  })

  it('needs the bearer token', async () => {
    const r = await rig([])
    expect((await fetch(`${r.base}/api/touchpoints`)).status).toBe(401)
  })
})
