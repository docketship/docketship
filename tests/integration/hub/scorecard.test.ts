// docketship#4095: the hub folds merge, Fix, answer and revert events into one `scorecard_day` row per repo, day and metric.
// A real hub over a memory store and an in-memory SQLite database: merges arrive as relay deliveries, Fix and auto-merge records through the ledger's own write path, PR checks
// through the mirror's PR write, and the answer wait through the hub's derive and row log. `gh` is a fake. No test spawns `gh` or T3.
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { MirrorIssue, MirrorPr } from '../../../src/github-mirror/types.ts'
import type { DeliverySink, DeliverySource } from '../../../src/producer/runtime/deliveries.ts'
import { createHubLedgerStore } from '../../../packages/hub/src/hub-ledger-store.ts'
import { createHubMirrorStore } from '../../../packages/hub/src/hub-mirror-store.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { startHubServer } from '../../../packages/hub/src/serve.ts'
import { fakeGitHub } from '../../helpers/fakes/github.ts'

const REPO = 'Acme/App'
const START = Date.parse('2026-11-09T10:00:00Z')
const DAY = '2026-11-09'

interface Commit {
  authors: string[]
  authoredDate?: string
  /** 2 for a merge commit. */
  parents?: number
}
const AGENT: Commit = { authors: ['dana-dev', 'claude'] }
const HUMAN: Commit = { authors: ['dana-dev'] }

interface FakePr {
  title?: string
  body?: string
  commits?: Commit[]
  merged?: boolean
  /** GitHub's rollup over every check of the head; default SUCCESS. */
  rollup?: string
}

const prRead = (number: number, pr: FakePr, at: string) => ({
  number,
  title: pr.title ?? `PR ${number}`,
  body: pr.body ?? `Closes #${number + 100}`,
  mergedAt: pr.merged === false ? null : at,
  closedAt: at,
  closingIssuesReferences: { nodes: [] },
  head: { nodes: [{ commit: { statusCheckRollup: { state: pr.rollup ?? 'SUCCESS' } } }] },
  commits: { totalCount: (pr.commits ?? [AGENT]).length, nodes: (pr.commits ?? [AGENT]).map((c) => ({ commit: { parents: { totalCount: c.parents ?? 1 }, authoredDate: c.authoredDate ?? '2026-11-09T08:00:00Z', authors: { nodes: c.authors.map((login) => ({ user: { login } })) } } })) },
})

const issue = (number: number, extra: Partial<MirrorIssue> = {}): MirrorIssue => ({
  number,
  title: `Story ${number}`,
  state: 'open',
  stateReason: null,
  body: `## Done when\n\n- test: it works (${number})\n\n## Won't\n\n- nothing else\n\n## Related\n\n- none found: story related printed no candidates\n`,
  url: `https://github.com/acme/app/issues/${number}`,
  updatedAt: '2026-11-09T08:00:00Z',
  createdAt: '2026-11-01T08:00:00Z',
  labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }],
  comments: [],
  parent: { number: 1, state: 'open', labels: ['epic'] },
  ...extra,
})
const epic = (): MirrorIssue => ({ ...issue(1), title: 'EPIC: the loop', labels: [{ name: 'epic' }], parent: null, body: '## Done when\n- [ ] the day holds\n' })
const asking = (number: number): MirrorIssue =>
  issue(number, { labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }, { name: 'needs-decision', color: 'd93f0b' }], body: `${issue(number).body}\n## Parked\n\n- Owner-only: executive. Which price should the plan show?\n`, updatedAt: '2026-11-09T09:00:00Z' })

const mirrorPr = (number: number, headSha: string, checks: MirrorPr['checks'], mergeable = 'MERGEABLE'): MirrorPr => ({
  number, title: `PR ${number}`, state: 'open', draft: false, headSha, headRef: `story/${number}`, baseRef: 'develop', updatedAt: '2026-11-09T09:00:00Z', labels: [], checks, ext: { mergeable },
})

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const until = async (check: () => boolean): Promise<boolean> => {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (check()) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return check()
}

async function startHub(options: { issues?: MirrorIssue[] } = {}) {
  const raw = createMemoryStateStore()
  const hubStore = openHubStore({ path: ':memory:' })
  const mirror = createHubMirrorStore(hubStore, () => undefined)
  const issues = options.issues ?? [epic()]
  await mirror.saveIssues(REPO, issues, issues.map((i) => i.number), [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
  const ledger = createHubLedgerStore(raw, hubStore, () => undefined)

  const prs = new Map<number, FakePr>()
  const clock = { at: START }
  /** The next `reads` PR reads fail, as a rate limit or a 502 does. */
  const failing = { reads: 0 }
  const gh = fakeGitHub({
    run: (args) => {
      if (!args.some((a) => a.startsWith('query=') && a.includes('query ScorecardPr('))) return ''
      if (failing.reads > 0) {
        failing.reads -= 1
        throw new Error('502 Bad Gateway')
      }
      const number = Number(args.find((a) => a.startsWith('number='))?.slice('number='.length))
      const pr = prs.get(number)
      if (pr === undefined) throw new Error(`no fake PR ${number}`)
      return JSON.stringify({ data: { repository: { pullRequest: prRead(number, pr, new Date(clock.at).toISOString()) } } })
    },
  })

  let sink: DeliverySink | undefined
  const source: DeliverySource = {
    connect: (s) => {
      sink = s
      s.connected([REPO])
      return () => undefined
    },
  }
  const logs: string[] = []
  const hub = await startHubServer({ port: 0, token: 'test-token', version: 'test', store: raw, repos: () => [REPO], log: (line) => logs.push(line), ledgerPollMs: 20, hubStore, incrementalDerive: true, source, gh, now: () => clock.at })
  cleanups.push(() => hub.stop())

  let deliveries = 0
  /** A `pull_request closed` delivery, as the relay sends it. Each call is a new delivery id. */
  const close = (number: number, pr: FakePr = {}): void => {
    prs.set(number, pr)
    deliveries += 1
    sink?.delivery({
      id: `d-pr-${number}-${deliveries}`, repo: REPO, event: 'pull_request', pr: number, updatedAt: new Date(clock.at).toISOString(),
      state: { action: 'closed', pull_request: { number, title: pr.title ?? `PR ${number}`, state: 'closed', draft: false, merged: pr.merged !== false, head: { sha: 'abc1234', ref: `story/${number}` }, base: { ref: 'develop' }, updated_at: new Date(clock.at).toISOString(), labels: [], body: pr.body ?? '' } },
    })
  }
  let records = 0
  /** One automation record, through the write path every hub rule uses. */
  const record = async (number: number, rule: string, headSha: string, value: string | null = null): Promise<void> => {
    records += 1
    await ledger.putRecords('automation', { [`cmd-${records}`]: { commandId: `cmd-${records}`, threadId: `pr:${REPO}#${number}`, rule, key: headSha, value, at: new Date(clock.at).toISOString(), messageId: null } })
  }
  /** A launch retry's record: `threadId` is the stuck thread, `key` the PR's subject key (reqts: the retry rules write the subject, not the head sha). */
  const retryRecord = async (number: number, rule: string, value: string | null): Promise<void> => {
    records += 1
    await ledger.putRecords('automation', { [`cmd-${records}`]: { commandId: `cmd-${records}`, threadId: `thread-${number}`, rule, key: `pr:${REPO}#${number}`, value, at: new Date(clock.at).toISOString(), messageId: null } })
  }
  const rows = () => hubStore.scorecard.days().map((d) => ({ ...d }))
  const row = (metric: string, day = DAY) => rows().find((d) => d.repo === 'acme/app' && d.day === day && d.metric === metric)
  return { hub, hubStore, mirror, logs, prs, clock, failing, close, record, retryRecord, rows, row, deliver: (d: Parameters<DeliverySink['delivery']>[0]) => sink?.delivery(d) }
}

/** docketship#4098: the events the drill-down lists for one metric. */
const events = (h: Awaited<ReturnType<typeof startHub>>, metric: string) => h.hubStore.scorecard.events({ sinceDay: '2000-01-01', repo: 'acme/app' }).filter((e) => e.metric === metric)

describe('hands-off-merge (docketship#4095)', () => {
  it('a merge with no human commit raises hits and total; a merge with two raises only the total', async () => {
    const h = await startHub()
    h.close(5, { commits: [AGENT, AGENT] })
    expect(await until(() => h.row('hands-off-merge')?.total === 1)).toBe(true)
    expect(h.row('hands-off-merge')).toMatchObject({ repo: 'acme/app', day: DAY, hits: 1, total: 1, sumMs: 0 })
    // docketship#4098: the merge is also an event the drill-down lists, with its PR link.
    expect(events(h, 'hands-off-merge')).toEqual([expect.objectContaining({ number: 5, title: 'PR 5', hit: true, detail: 'no human commit', url: 'https://github.com/acme/app/pull/5' })])

    h.close(6, { commits: [AGENT, HUMAN, HUMAN] })
    expect(await until(() => h.row('hands-off-merge')?.total === 2)).toBe(true)
    expect(h.row('hands-off-merge')).toMatchObject({ hits: 1, total: 2 })
    expect(events(h, 'hands-off-merge').map((e) => `#${e.number} ${e.hit}`)).toEqual(['#5 true', '#6 false'])
  })

  it('does not count a merge of the base branch, which lists no agent, as a human commit', async () => {
    const h = await startHub()
    await h.record(5, 'fix', 'red-sha')
    h.close(5, { commits: [AGENT, { authors: ['dana-dev'], parents: 2, authoredDate: '2026-11-09T10:30:00Z' }] })
    expect(await until(() => h.row('fix-first-try') !== undefined && h.row('hands-off-merge') !== undefined)).toBe(true)
    expect(h.row('hands-off-merge')).toMatchObject({ hits: 1, total: 1 })
    expect(h.row('fix-first-try')).toMatchObject({ hits: 1, total: 1 })
  })

  it('counts no PR a person opened and no PR that closes no story', async () => {
    const h = await startHub()
    h.close(5, { commits: [HUMAN, AGENT] })
    h.close(6, { body: 'a chore with no issue' })
    h.close(7)
    expect(await until(() => h.row('hands-off-merge') !== undefined)).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(h.row('hands-off-merge')).toMatchObject({ hits: 1, total: 1 })
  })

  it('the same merge delivered twice changes nothing', async () => {
    const h = await startHub()
    await h.record(5, 'auto-merge', 'sha-a')
    h.close(5)
    expect(await until(() => h.row('merge-reverted') !== undefined && h.row('hands-off-merge') !== undefined)).toBe(true)
    const before = h.rows()
    h.close(5)
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(h.rows()).toEqual(before)
  })
})

describe('merge-reverted (docketship#4095)', () => {
  const revert = { title: 'Revert "PR 5"', body: 'Reverts Acme/App#5', commits: [HUMAN] }

  it('a merged Revert PR naming a merged auto-merge PR raises hits, once however often it is delivered', async () => {
    const h = await startHub()
    await h.record(5, 'auto-merge', 'sha-a')
    h.close(5)
    expect(await until(() => h.row('merge-reverted')?.total === 1)).toBe(true)
    expect(h.row('merge-reverted')).toMatchObject({ hits: 0, total: 1 })
    h.close(9, revert)
    expect(await until(() => h.row('merge-reverted')?.hits === 1)).toBe(true)
    h.close(9, revert)
    h.close(10, revert)
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(h.row('merge-reverted')).toMatchObject({ hits: 1, total: 1 })
    // docketship#4098: the merge and its revert are two events of PR 5, each naming its title.
    expect(events(h, 'merge-reverted').map((e) => `#${e.number} ${e.title} ${e.hit} ${e.detail}`)).toEqual(['#5 PR 5 false auto-merged', '#5 PR 5 true reverted'])
  })

  it("matches a quoted title that ends with its story's number, not a PR's", async () => {
    const h = await startHub()
    await h.record(5, 'auto-merge', 'sha-a')
    h.close(5, { title: 'fix(hub): one thing (#4187)' })
    expect(await until(() => h.row('merge-reverted')?.total === 1)).toBe(true)
    h.close(9, { title: 'Revert "fix(hub): one thing (#4187)"', body: '', commits: [HUMAN] })
    expect(await until(() => h.row('merge-reverted')?.hits === 1)).toBe(true)
  })

  it("matches a squash subject quoted with the PR's own number", async () => {
    const h = await startHub()
    await h.record(5, 'auto-merge', 'sha-a')
    h.close(5, { title: 'fix(hub): one thing' })
    expect(await until(() => h.row('merge-reverted')?.total === 1)).toBe(true)
    h.close(9, { title: 'Revert "fix(hub): one thing (#5)"', body: 'This reverts commit abc1234.', commits: [HUMAN] })
    expect(await until(() => h.row('merge-reverted')?.hits === 1)).toBe(true)
  })

  // docketship#5028: the hub reads a Revert's body from GitHub's `ScorecardPr` read (`PR_FIELDS` selects `body`), not from the `prs` row, so a body line alone names the reverted PR.
  it("counts a Revert that names the PR only in its body: the quoted title matches no PR (docketship#5028)", async () => {
    const h = await startHub()
    await h.record(5, 'auto-merge', 'sha-a')
    h.close(5, { title: 'fix(hub): one thing' })
    expect(await until(() => h.row('merge-reverted')?.total === 1)).toBe(true)
    h.close(9, { title: 'Revert "a title no merged PR has"', body: 'Reverts Acme/App#5', commits: [HUMAN] })
    expect(await until(() => h.row('merge-reverted')?.hits === 1)).toBe(true)
    expect(h.row('merge-reverted')).toMatchObject({ hits: 1, total: 1 })
    expect(events(h, 'merge-reverted').map((e) => `#${e.number} ${e.hit} ${e.detail}`)).toEqual(['#5 false auto-merged', '#5 true reverted'])
  })

  it("counts a body line that names the PR without its repo, and ignores one that names another repo's PR (docketship#5028)", async () => {
    const h = await startHub()
    await h.record(5, 'auto-merge', 'sha-a')
    h.close(5, { title: 'fix(hub): one thing' })
    expect(await until(() => h.row('merge-reverted')?.total === 1)).toBe(true)
    h.close(8, { title: 'Revert "a title no merged PR has"', body: 'Reverts other/repo#5', commits: [HUMAN] })
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(h.row('merge-reverted')).toMatchObject({ hits: 0, total: 1 })
    h.close(9, { title: 'Revert "another title no merged PR has"', body: 'Reverts #5', commits: [HUMAN] })
    expect(await until(() => h.row('merge-reverted')?.hits === 1)).toBe(true)
  })

  // docketship#5045: the merged reverts written as conventional commits (#797, #2180, #2291, #3967 are these shapes).
  it.each([
    ['a `(reverts #N)` note in the title', 'fix(page): undo the change (reverts #5)', ''],
    ['a `revert(scope):` type and a `Reverts #N` body line', 'revert(ci): a PR runs 1 shard again', 'It was slow.\n\n- Reverts #5. Three probe PRs took 148 s.'],
    ['a description that starts `revert #N`', 'fix(page): revert #5, so the text goes back to its old sizes', ''],
    ['a `revert:` type that names the repo in the title', 'revert: reverts Acme/App#5', ''],
  ])('counts a conventional title with %s, on the reverted PR\'s merge day (docketship#5045)', async (_shape, title, body) => {
    const h = await startHub()
    await h.record(5, 'auto-merge', 'sha-a')
    h.close(5, { title: 'fix(hub): one thing' })
    expect(await until(() => h.row('merge-reverted')?.total === 1)).toBe(true)
    h.clock.at += 24 * 3_600_000
    h.close(9, { title, body, commits: [HUMAN] })
    expect(await until(() => h.row('merge-reverted')?.hits === 1)).toBe(true)
    expect(h.rows().filter((d) => d.metric === 'merge-reverted')).toEqual([expect.objectContaining({ day: DAY, hits: 1, total: 1 })])
  })

  it('counts nothing for a title that only mentions a revert, a `revert:` title that names no PR, or another repo\'s PR (docketship#5045)', async () => {
    const h = await startHub()
    for (const number of [5, 6]) {
      await h.record(number, 'auto-merge', `sha-${number}`)
      h.close(number, { title: `fix(hub): thing ${number}` })
    }
    expect(await until(() => h.row('merge-reverted')?.total === 2)).toBe(true)
    h.close(9, { title: 'feat: add a revert button', body: '', commits: [HUMAN] })
    // Only a revert title makes the body line a target.
    h.close(10, { title: 'feat: add a revert button', body: 'The button reverts #5 on a press.\nReverts #5', commits: [HUMAN] })
    h.close(11, { title: 'revert(ci): one shard again', body: 'See #5.', commits: [HUMAN] })
    h.close(12, { title: 'fix(page): undo the change (reverts other/repo#5)', body: '', commits: [HUMAN] })
    h.close(13, { title: 'fix(page): revert the row sizes from #5', body: 'Reverts #5', commits: [HUMAN] })
    // PR 6's revert is delivered last: once it counts, the five before it have been read.
    h.close(14, { title: 'fix(page): undo the change (reverts #6)', body: '', commits: [HUMAN] })
    expect(await until(() => h.row('merge-reverted')?.hits === 1)).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(events(h, 'merge-reverted').filter((e) => e.hit).map((e) => e.number)).toEqual([6])
  })

  it('takes the PR a conventional title names over the one its body line names (docketship#5045)', async () => {
    const h = await startHub()
    for (const number of [5, 6]) {
      await h.record(number, 'auto-merge', `sha-${number}`)
      h.close(number, { title: `fix(hub): thing ${number}` })
    }
    expect(await until(() => h.row('merge-reverted')?.total === 2)).toBe(true)
    h.close(9, { title: 'revert(hub): thing 6 goes (reverts #6)', body: 'Reverts #5', commits: [HUMAN] })
    expect(await until(() => h.row('merge-reverted')?.hits === 1)).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(events(h, 'merge-reverted').filter((e) => e.hit).map((e) => e.number)).toEqual([6])
  })

  it("puts a later day's revert on the original merge's day, matched by the quoted title", async () => {
    const h = await startHub()
    await h.record(5, 'auto-merge', 'sha-a')
    h.close(5, { title: 'fix(hub): one thing' })
    expect(await until(() => h.row('merge-reverted')?.total === 1)).toBe(true)
    h.clock.at += 24 * 3_600_000
    h.close(9, { title: 'Revert "fix(hub): one thing"', body: '', commits: [HUMAN] })
    expect(await until(() => h.row('merge-reverted')?.hits === 1)).toBe(true)
    expect(h.rows().filter((d) => d.metric === 'merge-reverted')).toHaveLength(1)
  })

  it('counts the auto-merge when its record is written after the merge delivery', async () => {
    const h = await startHub()
    h.close(5)
    expect(await until(() => h.row('hands-off-merge') !== undefined)).toBe(true)
    expect(h.row('merge-reverted')).toBeUndefined()
    await h.record(5, 'auto-merge', 'sha-a')
    expect(await until(() => h.row('merge-reverted')?.total === 1)).toBe(true)
  })

  it('counts nothing for a refused auto-merge, or a revert of a PR a person merged', async () => {
    const h = await startHub()
    await h.record(5, 'auto-merge', 'sha-a', '#5 has checks failing')
    h.close(5)
    h.close(9, revert)
    expect(await until(() => h.row('hands-off-merge') !== undefined)).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(h.row('merge-reverted')).toBeUndefined()
  })
})

describe('fix-first-try (docketship#4095)', () => {
  const green = async (h: Awaited<ReturnType<typeof startHub>>, number: number, sha: string): Promise<void> => {
    await h.mirror.savePrs(REPO, [mirrorPr(number, sha, 'success')], [number], [])
  }

  it('a Fix that goes green after its first launch raises hits, once', async () => {
    const h = await startHub()
    h.prs.set(5, { merged: false })
    await h.mirror.savePrs(REPO, [mirrorPr(5, 'red-sha', 'failure')], [5], [])
    await h.record(5, 'fix', 'red-sha')
    await green(h, 5, 'fixed-sha')
    expect(await until(() => h.row('fix-first-try') !== undefined)).toBe(true)
    expect(h.row('fix-first-try')).toMatchObject({ hits: 1, total: 1 })
    expect(events(h, 'fix-first-try')).toEqual([expect.objectContaining({ number: 5, hit: true, detail: 'Fix 1, green' })])
    h.close(5)
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(h.row('fix-first-try')).toMatchObject({ hits: 1, total: 1 })
  })

  it('a Fix with a rerun record before green raises only the total', async () => {
    const h = await startHub()
    h.prs.set(5, { merged: false })
    await h.record(5, 'fix', 'red-sha')
    await h.record(5, 'fix-rerun', 'red-sha')
    await green(h, 5, 'fixed-sha')
    expect(await until(() => h.row('fix-first-try') !== undefined)).toBe(true)
    expect(h.row('fix-first-try')).toMatchObject({ hits: 0, total: 1 })
  })

  it('waits while the head has not moved or still conflicts', async () => {
    const h = await startHub()
    h.prs.set(5, { merged: false })
    await h.record(5, 'fix', 'red-sha')
    await green(h, 5, 'red-sha')
    await h.mirror.savePrs(REPO, [mirrorPr(5, 'next-sha', 'success', 'CONFLICTING')], [5], [])
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(h.row('fix-first-try')).toBeUndefined()
  })

  it("waits while GitHub's rollup of every check is still pending, though one check turned the row green", async () => {
    const h = await startHub()
    h.prs.set(5, { merged: false, rollup: 'PENDING' })
    await h.record(5, 'fix', 'red-sha')
    await green(h, 5, 'fixed-sha')
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(h.row('fix-first-try')).toBeUndefined()
    // The last check passes: the row changes again and the PR is read again.
    h.prs.set(5, { merged: false })
    await h.mirror.savePrs(REPO, [{ ...mirrorPr(5, 'fixed-sha', 'success'), ext: { mergeable: 'MERGEABLE', checksAt: '2026-11-09T10:05:00Z' } }], [5], [])
    expect(await until(() => h.row('fix-first-try') !== undefined)).toBe(true)
    expect(h.row('fix-first-try')).toMatchObject({ hits: 1, total: 1 })
  })

  it.each([
    ['a second Fix', async (h: Awaited<ReturnType<typeof startHub>>) => h.record(5, 'fix', 'second-sha'), {}],
    ['an escalation', async (h: Awaited<ReturnType<typeof startHub>>) => h.record(5, 'fix-escalated', 'red-sha'), {}],
    ["a person's commit after the Fix launch", async () => undefined, { commits: [AGENT, { authors: ['dana-dev'], authoredDate: '2026-11-09T10:30:00Z' }] }],
    ['a close without a merge', async () => undefined, { merged: false }],
  ])('%s is a miss', async (_name, extra, pr: FakePr) => {
    const h = await startHub()
    await h.record(5, 'fix', 'red-sha')
    await extra(h)
    h.close(5, pr)
    expect(await until(() => h.row('fix-first-try') !== undefined)).toBe(true)
    expect(h.row('fix-first-try')).toMatchObject({ hits: 0, total: 1 })
  })

  it('a Fix that failed to start is no launch, and its retried launch is the first', async () => {
    const h = await startHub()
    await h.record(5, 'fix', 'red-sha')
    await h.record(5, 'fix', 'red-sha', 'failed:t3-unreachable')
    await h.record(5, 'fix', 'red-sha')
    h.close(5)
    expect(await until(() => h.row('fix-first-try') !== undefined)).toBe(true)
    expect(h.row('fix-first-try')).toMatchObject({ hits: 1, total: 1 })
  })
})

describe('answer-time (docketship#4095)', () => {
  it('a row leaving needs-you / answer 40 minutes after it entered adds 2,400,000 ms and 1 answer', async () => {
    const h = await startHub({ issues: [epic(), asking(7)] })
    // The page's read: the row log observes the rows a derive serves.
    expect((await fetch(`${h.hub.url}/api/rows`, { headers: { Authorization: 'Bearer test-token' } })).status).toBe(200)
    expect(await until(() => h.hubStore.scorecard.facts('acme/app#7').length > 0)).toBe(true)
    expect(h.row('answer-time')).toBeUndefined()
    h.clock.at += 40 * 60_000
    h.deliver({
      id: 'd-answered', repo: REPO, event: 'issues', issue: 7, updatedAt: new Date(h.clock.at).toISOString(),
      // The answer: the Parked bullet and its `needs-decision` label go.
      state: { action: 'unlabeled', issue: { number: 7, title: 'Story 7', state: 'open', state_reason: null, body: issue(7).body, html_url: 'https://github.com/acme/app/issues/7', updated_at: new Date(h.clock.at).toISOString(), created_at: '2026-11-01T08:00:00Z', labels: issue(7).labels, comments: 0 } },
    })
    expect(await until(() => h.row('answer-time') !== undefined)).toBe(true)
    expect(h.row('answer-time')).toMatchObject({ hits: 0, total: 1, sumMs: 2_400_000 })
    expect(events(h, 'answer-time')).toEqual([expect.objectContaining({ number: 7, title: 'acme/app#7', hit: null, sumMs: 2_400_000 })])
  })
})

describe('an event the scorecard first fails to read (docketship#4209)', () => {
  it('a closed PR whose first read fails is counted by a later read, with no backfill', async () => {
    const h = await startHub()
    h.failing.reads = 1
    h.close(5, { commits: [AGENT, AGENT] })
    expect(await until(() => h.logs.some((line) => line.includes('scorecard: the closed PR acme/app#5 failed')))).toBe(true)
    expect(h.row('hands-off-merge')).toBeUndefined()
    // Any ledger or PR commit wakes the scorecard; the failed read is due again after its wait.
    h.clock.at += 10 * 60_000
    await h.record(9, 'fix', 'other-sha')
    expect(await until(() => h.row('hands-off-merge')?.total === 1)).toBe(true)
    expect(h.row('hands-off-merge')).toMatchObject({ hits: 1, total: 1 })
    // The read that worked ends the retry: nothing counts twice.
    h.clock.at += 10 * 60_000
    await h.record(9, 'fix', 'third-sha')
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(h.row('hands-off-merge')).toMatchObject({ hits: 1, total: 1 })
  })

  it('a merge only the mirror saw leave the open PRs is read and counted', async () => {
    const h = await startHub()
    h.prs.set(5, { commits: [AGENT] })
    await h.mirror.savePrs(REPO, [mirrorPr(5, 'abc1234', 'success')], [5], [])
    // The scorecard reads the green PR before the gap read removes it: a PR written and removed between two wakes leaves only a tombstone.
    expect(await until(() => h.hubStore.readCursor('scorecard:prs') > 0)).toBe(true)
    // The gap read removes the PR from the open set; no delivery names it.
    const seen = h.hubStore.readCursor('scorecard:prs')
    await h.mirror.savePrs(REPO, [], [], [5])
    expect(await until(() => h.hubStore.readCursor('scorecard:prs') > seen)).toBe(true)
    h.clock.at += 5 * 60_000
    await h.record(9, 'fix', 'other-sha')
    expect(await until(() => h.row('hands-off-merge')?.total === 1)).toBe(true)
  })

  it('a green PR whose read fails is read again on a later wake', async () => {
    const h = await startHub()
    h.prs.set(5, { merged: false })
    await h.record(5, 'fix', 'red-sha')
    h.failing.reads = 1
    await h.mirror.savePrs(REPO, [mirrorPr(5, 'fixed-sha', 'success')], [5], [])
    expect(await until(() => h.logs.some((line) => line.includes('green PR acme/app#5 not read')))).toBe(true)
    expect(h.row('fix-first-try')).toBeUndefined()
    h.clock.at += 10 * 60_000
    await h.record(9, 'fix', 'other-sha')
    expect(await until(() => h.row('fix-first-try') !== undefined)).toBe(true)
    expect(h.row('fix-first-try')).toMatchObject({ hits: 1, total: 1 })
  })
})

describe('a wait whose row disappears (docketship#4209)', () => {
  it('ends the wait of a row that leaves needs-you / answer by leaving the derive, once', async () => {
    const h = await startHub({ issues: [epic(), asking(7)] })
    const read = async (): Promise<number> => (await fetch(`${h.hub.url}/api/rows`, { headers: { Authorization: 'Bearer test-token' } })).status
    expect(await read()).toBe(200)
    expect(await until(() => h.hubStore.scorecard.fact('acme/app#7', 'answer-since') !== null)).toBe(true)
    h.clock.at += 25 * 60_000
    // The story leaves the mirror, so the derive no longer lists its row.
    await h.mirror.saveIssues(REPO, [epic()], [1], [7])
    expect(await read()).toBe(200)
    expect(await until(() => h.row('answer-time') !== undefined)).toBe(true)
    expect(h.row('answer-time')).toMatchObject({ hits: 0, total: 1, sumMs: 1_500_000 })
    h.clock.at += 25 * 60_000
    expect(await read()).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(h.row('answer-time')).toMatchObject({ total: 1, sumMs: 1_500_000 })
  })

  it('opens a second wait when the row returns reading needs-you / answer, and counts it when answered (docketship#4662)', async () => {
    const h = await startHub({ issues: [epic(), asking(7)] })
    const read = async (): Promise<number> => (await fetch(`${h.hub.url}/api/rows`, { headers: { Authorization: 'Bearer test-token' } })).status
    expect(await read()).toBe(200)
    expect(await until(() => h.hubStore.scorecard.fact('acme/app#7', 'answer-since') !== null)).toBe(true)
    h.clock.at += 25 * 60_000
    await h.mirror.saveIssues(REPO, [epic()], [1], [7])
    expect(await read()).toBe(200)
    expect(await until(() => h.row('answer-time') !== undefined)).toBe(true)
    expect(h.row('answer-time')).toMatchObject({ total: 1, sumMs: 1_500_000 })
    // The row returns with the snapshot the row log already holds: it logs no transition.
    h.clock.at += 25 * 60_000
    await h.mirror.saveIssues(REPO, [epic(), asking(7)], [1, 7], [])
    expect(await read()).toBe(200)
    expect(await until(() => h.hubStore.scorecard.fact('acme/app#7', 'answer-since') !== null)).toBe(true)
    // The answer: the Parked bullet and its `needs-decision` label go.
    h.clock.at += 10 * 60_000
    await h.mirror.saveIssues(REPO, [epic(), issue(7)], [1, 7], [])
    expect(await read()).toBe(200)
    expect(await until(() => h.row('answer-time')?.total === 2)).toBe(true)
    expect(h.row('answer-time')).toMatchObject({ hits: 0, total: 2, sumMs: 2_100_000 })
  })
})

describe('a Fix retry that did not launch (docketship#4209)', () => {
  const step = (h: Awaited<ReturnType<typeof startHub>>): void => void (h.clock.at += 1000)

  it('a failed outage retry on a Fix that went green first time leaves fix-first-try hits at 1', async () => {
    const h = await startHub()
    h.prs.set(5, { merged: false })
    await h.record(5, 'fix', 'red-sha')
    step(h)
    await h.retryRecord(5, 'outage-retry', null)
    await h.record(5, 'fix', 'red-sha')
    step(h)
    await h.retryRecord(5, 'outage-retry', 'failed')
    step(h)
    await h.mirror.savePrs(REPO, [mirrorPr(5, 'fixed-sha', 'success')], [5], [])
    expect(await until(() => h.row('fix-first-try') !== undefined)).toBe(true)
    expect(h.row('fix-first-try')).toMatchObject({ hits: 1, total: 1 })
  })

  it('a failed internal retry is no launch either, and an outage retry that launched is a miss', async () => {
    const h = await startHub()
    h.prs.set(5, { merged: false })
    await h.record(5, 'fix', 'red-sha')
    step(h)
    await h.retryRecord(5, 'internal-retry', null)
    await h.record(5, 'fix', 'red-sha')
    step(h)
    await h.retryRecord(5, 'internal-retry', 'failed')
    step(h)
    await h.retryRecord(5, 'outage-retry', null)
    await h.record(5, 'fix', 'red-sha')
    step(h)
    await h.mirror.savePrs(REPO, [mirrorPr(5, 'fixed-sha', 'success')], [5], [])
    expect(await until(() => h.row('fix-first-try') !== undefined)).toBe(true)
    expect(h.row('fix-first-try')).toMatchObject({ hits: 0, total: 1 })
  })

  it('a Fix whose first send failed and whose config retry launched counts as one launch', async () => {
    const h = await startHub()
    h.prs.set(5, { merged: false })
    await h.record(5, 'fix', 'red-sha')
    step(h)
    await h.record(5, 'fix', 'red-sha', 'failed:t3-unreachable')
    step(h)
    await h.retryRecord(5, 'config-retry', null)
    step(h)
    await h.mirror.savePrs(REPO, [mirrorPr(5, 'fixed-sha', 'success')], [5], [])
    expect(await until(() => h.row('fix-first-try') !== undefined)).toBe(true)
    expect(h.row('fix-first-try')).toMatchObject({ hits: 1, total: 1 })
  })
})
