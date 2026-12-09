// docketship#4075 (reqts/lessons.md § A lesson past the threshold shows a Promote to rule row): a lesson at the threshold is a `lesson:` row in needs-you / promote; Promote opens a PR that adds one
// `.claude/rules/<slug>.md`; the PR's webhook moves the lesson to `promoted` or back to `active`; 14 days with no merge shows the row again; Retire closes the lesson. Everything runs against the served hub
// over HTTP, with a temp SQLite store, a fake GitHub (tests/helpers/fake-rule-pr-gh.ts) and webhook deliveries from a fake relay. No test spawns `gh` or reaches T3.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { policyFrom } from '../../../src/policy/repo-file.ts'
import { createPolicySource } from '../../../packages/hub/src/github-read/policy-source.ts'
import type { PolicySnapshot } from '../../../src/core/model.ts'
import { needsBucket } from '../../../src/core/needs-matrix.ts'
import { cardContractProblems } from '../../../src/core/card-contract.ts'
import type { Action, Decision } from '../../../src/core/model.ts'
import { lessonCli, type HubCliDeps } from '../../../packages/hub/src/cli.ts'
import type { AttentionRow } from '../../../src/core/attention.ts'
import type { HubStore } from '../../../src/ports/hub-store.ts'
import type { DeliverySink, DeliverySource } from '../../../src/producer/runtime/deliveries.ts'
import { fakeRulePrGh, type FakeRulePrGh } from '../../helpers/fake-rule-pr-gh.ts'
import { REPO, issue, post as postRow, rig, stopRigs, verb, type Rig } from '../../helpers/hub-rig.js'
import { tmpDir } from '../../helpers/tmp.ts'

vi.setConfig({ testTimeout: 30_000 })

const DAY = 86_400_000
const NOW = Date.parse('2026-11-06T12:00:00.000Z')
const auth = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' }
const GLOBS = ['src/**', 'tests/**']
const TITLE = 'Cap the retry in one place'

afterEach(async () => {
  await stopRigs()
})

const openStore = (): HubStore => openHubStore({ path: join(tmpDir('lesson-promote-'), 'hub.db') })

interface SeedOptions {
  title?: string
  repo?: string
  paths?: string[]
  source?: unknown
  /** Stories whose clean merge credited the lesson. */
  helped?: number
}

/** One active lesson, credited `helped` once by each of `helped` distinct stories, as a launch and a clean merge credit it. */
function seed(store: HubStore, options: SeedOptions = {}): string {
  const { title = TITLE, repo = REPO, paths = GLOBS, source = { thread: 'dk.3326', run: 'abc' }, helped = 5 } = options
  const { id } = store.lessons.add({ title, text: `${title}.`, repo, paths, source, state: 'active', now: NOW - DAY }).lesson
  for (let n = 0; n < helped; n += 1) credit(store, id, 100 + n)
  return id
}

function credit(store: HubStore, id: string, story: number): void {
  const key = `story:${REPO}#${story}-${id}`
  store.lessons.carried([id], { threadId: `t-${story}`, story: key, now: NOW - DAY })
  store.lessons.credit(key, { now: NOW - DAY })
}

interface World {
  rig: Rig
  gh: FakeRulePrGh
  store: HubStore
  /** Moves the hub's clock forward. */
  advance(ms: number): void
  /** The webhook of a rule PR closing: GitHub's own state moves first, then the delivery reaches the hub. */
  close(number: number, merged: boolean): void
}

async function world(store: HubStore, options: { files?: Record<string, string>; issues?: ReturnType<typeof issue>[]; policy?: () => PolicySnapshot } = {}): Promise<World> {
  const gh = fakeRulePrGh(REPO, options.files ?? {})
  let clock = NOW
  let sink: DeliverySink | undefined
  const source: DeliverySource = { connect: (s) => { sink = s; s.connected([REPO]); return () => undefined } }
  const r = await rig({
    gh: { run: (args) => gh.run(args) },
    betaThreads: [], venusThreads: [],
    ...(options.issues === undefined ? {} : { issues: options.issues }),
    hubOver: { hubStore: store, source, now: () => clock },
    rows: { now: () => new Date(clock), ...(options.policy === undefined ? {} : { policy: options.policy }) },
  })
  let delivery = 0
  const close = (number: number, merged: boolean): void => {
    const pr = gh.prs.find((p) => p.number === number)
    if (pr === undefined) throw new Error(`no fake PR #${number}`)
    pr.state = 'closed'
    pr.merged = merged
    delivery += 1
    const updated = new Date(clock).toISOString()
    sink?.delivery({
      id: `rule-pr-${delivery}`, repo: REPO, event: 'pull_request', pr: number, updatedAt: updated,
      state: { action: 'closed', pull_request: { number, title: pr.title, state: 'closed', draft: false, merged, body: pr.body, head: { sha: 'abc1234', ref: pr.head }, base: { ref: pr.base }, updated_at: updated, created_at: updated, html_url: `https://github.com/${REPO}/pull/${number}`, labels: [], user: { login: 'owner' } } },
    })
  }
  return { rig: r, gh, store, advance: (ms) => void (clock += ms), close }
}

interface LessonRow {
  key: string
  kind: string
  repo: string
  title: string
  url: string
  presentation: {
    section: string
    need?: string
    label: string
    actions: Array<{ op: string; href?: string }>
    decision?: { question: string; lesson?: Record<string, unknown> }
  }
}

const rowsOf = async (w: World, section?: string): Promise<LessonRow[]> => {
  const res = await fetch(`${w.rig.hub.url}/api/rows?$limit=500${section === undefined ? '' : `&section=${section}`}`, { headers: auth })
  expect(res.status, await res.clone().text()).toBe(200)
  return ((await res.json()) as { data: LessonRow[] }).data.filter((row) => row.key.startsWith('lesson:'))
}
const lessonPost = (w: World, id: string, name: string): Promise<Response> => fetch(`${w.rig.hub.url}/api/lessons/${id}:${name}`, { method: 'POST', headers: auth, body: '{}' })
const lessonOf = async (w: World, id: string): Promise<Record<string, unknown>> => (await (await fetch(`${w.rig.hub.url}/api/lessons/${id}`, { headers: auth })).json()) as Record<string, unknown>
const promoted = async (w: World, id: string): Promise<{ number: number; url: string }> => {
  const res = await lessonPost(w, id, 'promote')
  expect(res.status, await res.clone().text()).toBe(200)
  return ((await res.json()) as { pr: { number: number; url: string } }).pr
}

describe('the lesson row (docketship#4075)', () => {
  it('lists a lesson stored before the hub started in needs-you / promote, in the quick bucket, with its four actions', async () => {
    const store = openStore()
    const id = seed(store)

    const w = await world(store)
    const rows = await rowsOf(w, 'needs-you')

    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ key: `lesson:${id}`, kind: 'lesson', repo: REPO, presentation: { section: 'needs-you', need: 'promote', label: `Promote to rule: ${TITLE}` } })
    expect(rows[0]!.presentation.actions.map((a) => a.op)).toEqual(['promote', 'retire-lesson', 'open-lesson', 'open-evidence'])
    const href = (op: string): string | undefined => rows[0]!.presentation.actions.find((a) => a.op === op)?.href
    expect(href('open-lesson')).toBe(`/api/lessons/${id}`)
    expect(href('open-evidence')).toMatch(/^(https:\/\/|\/api\/)/)
    expect(needsBucket(rows[0] as unknown as AttentionRow, {})).toBe('quick')
    expect(cardContractProblems(rows[0]!.presentation.decision as unknown as Decision, rows[0]!.presentation.actions as unknown as Action[])).toEqual([])
    expect(rows[0]!.presentation.decision).toMatchObject({
      question: `${id}: ${TITLE}`,
      lesson: { id, repo: REPO, paths: GLOBS, helped: 5, harmed: 0, stories: 5, rulePath: '.claude/rules/cap-the-retry-in-one-place.md', firstSeen: { on: '2026-11-05', from: 'thread dk.3326' } },
    })
  })

  it('stays quick when the lesson title names infrastructure', async () => {
    const store = openStore()
    seed(store, { title: 'Run pulumi preview before any AWS secret change' })

    const [row] = await rowsOf(await world(store), 'needs-you')

    expect(needsBucket(row as unknown as AttentionRow, {})).toBe('quick')
  })

  it('gives no row to a cross-repo lesson, a lesson below the threshold, or a lesson a correction harmed', async () => {
    const store = openStore()
    seed(store, { title: 'Cross repo lesson', repo: '*' })
    seed(store, { title: 'Four helps only', helped: 4 })
    const harmed = seed(store, { title: 'Harmed once' })
    store.lessons.harm(harmed, { threadId: 't-x', now: NOW })

    expect(await rowsOf(await world(store))).toEqual([])
  })

  it('shows the row at the next read once a merge takes a lesson past the threshold', async () => {
    const store = openStore()
    const id = seed(store, { helped: 4 })
    const w = await world(store)
    expect(await rowsOf(w)).toEqual([])

    credit(store, id, 200)

    await vi.waitFor(async () => expect((await rowsOf(w, 'needs-you')).map((row) => row.key)).toEqual([`lesson:${id}`]), { timeout: 5000 })
  })

  it.each([
    ['the PR its source names', { thread: 'dk.1', pr: 12 }, `https://github.com/${REPO}/pull/12`],
    ['the file its source names', { file: 'MISTAKES.md', heading: '## 2026-11-01: x' }, `https://github.com/${REPO}/blob/HEAD/MISTAKES.md`],
  ])('points Open evidence at %s', async (_what, source, url) => {
    const store = openStore()
    seed(store, { source })

    const [row] = await rowsOf(await world(store))

    expect(row!.presentation.actions.find((a) => a.op === 'open-evidence')?.href).toBe(url)
  })
})

describe('Promote (docketship#4075)', () => {
  it('opens one PR whose single added file is the rule with `paths:` frontmatter equal to the lesson globs', async () => {
    const store = openStore()
    const id = seed(store)
    const w = await world(store, { files: { 'README.md': 'hello' } })

    const pr = await promoted(w, id)

    expect(w.gh.prs).toHaveLength(1)
    expect(w.gh.prs[0]).toMatchObject({ number: pr.number, base: 'develop', state: 'open' })
    expect(w.gh.changed(w.gh.prs[0]!.head)).toEqual(['.claude/rules/cap-the-retry-in-one-place.md'])
    const text = w.gh.branches.get(w.gh.prs[0]!.head)!.get('.claude/rules/cap-the-retry-in-one-place.md')!
    const [, frontmatter, body] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text) ?? []
    expect(parseYaml(frontmatter ?? '')).toEqual({ paths: GLOBS })
    expect(body?.trim()).toBe(`${TITLE}.`)
    expect(await lessonOf(w, id)).toMatchObject({ state: 'promoting', promotion: { pr: { number: pr.number, url: pr.url, repo: REPO }, outcome: 'open', since: NOW } })
  })

  it('keeps the lesson’s words out of the PR’s title and body, so a “Closes #7” in a lesson closes no issue when the PR merges', async () => {
    const store = openStore()
    const id = seed(store, { title: 'Closes #7 needs the branch name' })
    const w = await world(store)

    await promoted(w, id)

    expect(`${w.gh.prs[0]!.title}\n${w.gh.prs[0]!.body}`).not.toMatch(/closes #7/i)
  })

  it('returns the same PR to a repeated call, and to two calls at once', async () => {
    const store = openStore()
    const id = seed(store)
    const w = await world(store)

    const [first, second] = await Promise.all([promoted(w, id), promoted(w, id)])
    const third = await promoted(w, id)

    expect([second.number, third.number]).toEqual([first.number, first.number])
    expect(w.gh.prs).toHaveLength(1)
  })

  it('reuses the lesson’s branch when a try before it left the branch with no PR', async () => {
    const store = openStore()
    const id = seed(store)
    const w = await world(store)
    w.gh.branches.set(`lesson/cap-the-retry-in-one-place-${id.toLowerCase()}`, new Map([['stray.txt', 'left over']]))

    await promoted(w, id)

    expect(w.gh.prs).toHaveLength(1)
    expect(w.gh.changed(w.gh.prs[0]!.head)).toEqual(['.claude/rules/cap-the-retry-in-one-place.md'])
  })

  it('leaves an existing rule file alone and adds its own beside it', async () => {
    const store = openStore()
    const id = seed(store)
    const w = await world(store, { files: { '.claude/rules/cap-the-retry-in-one-place.md': 'a hand-written rule' } })

    await promoted(w, id)

    expect(w.gh.changed(w.gh.prs[0]!.head)).toEqual([`.claude/rules/cap-the-retry-in-one-place-${id.toLowerCase()}.md`])
  })

  it.each([
    ['a cross-repo lesson', { repo: '*' }, 422],
    ['a lesson below the threshold', { helped: 4 }, 409],
  ])('refuses %s and writes nothing to GitHub', async (_what, options, status) => {
    const store = openStore()
    const id = seed(store, options)
    const w = await world(store)

    const res = await lessonPost(w, id, 'promote')

    expect(res.status).toBe(status)
    expect(w.gh.prs).toEqual([])
    expect([...w.gh.branches.keys()]).toEqual(['develop'])
    expect(store.lessons.get(id)?.state).toBe('active')
  })

  it('leaves a lesson superseded while Promote was writing, and closes the PR it opened', async () => {
    const store = openStore()
    const id = seed(store)
    const newer = store.lessons.add({ title: 'Newer', text: 'Newer.', repo: REPO, paths: [], source: {}, state: 'active', now: NOW }).lesson.id
    const w = await world(store)
    const real = w.gh.run
    w.gh.run = async (args) => {
      // The curator replaces the lesson between two of Promote's GitHub calls.
      if (args.includes('PUT')) store.lessons.supersede(id, newer)
      return real(args)
    }

    const res = await lessonPost(w, id, 'promote')

    expect(res.status, await res.clone().text()).toBe(409)
    expect(store.lessons.get(id)).toMatchObject({ state: 'superseded', supersededBy: newer })
    expect(w.gh.prs.map((pr) => pr.state)).toEqual(['closed'])
    expect(store.lessons.facts(id)?.promotion).toBeNull()
  })

  it('names the second of two open rules with one title by its lesson id, so their PRs add different files', async () => {
    const store = openStore()
    const first = seed(store)
    const second = store.lessons.add({ title: TITLE, text: 'Another sentence under the same title.', repo: REPO, paths: [], source: {}, state: 'active', now: NOW - DAY }).lesson.id
    for (let n = 0; n < 5; n += 1) credit(store, second, 300 + n)
    const w = await world(store)

    await promoted(w, first)
    await promoted(w, second)

    expect(w.gh.prs.map((pr) => w.gh.changed(pr.head))).toEqual([['.claude/rules/cap-the-retry-in-one-place.md'], [`.claude/rules/cap-the-retry-in-one-place-${second.toLowerCase()}.md`]])
  })

  it('answers 404 for an id the hub does not hold', async () => {
    const w = await world(openStore())

    expect((await lessonPost(w, 'L-99', 'promote')).status).toBe(404)
  })

  it('moves the row to waiting as `Rule PR open: #N` with Open PR, from the card’s own button', async () => {
    const store = openStore()
    const id = seed(store)
    const w = await world(store)
    await rowsOf(w)

    const res = await postRow(w.rig, `lesson:${id}`, 'promote')

    expect(res.status, await res.clone().text()).toBe(200)
    const number = w.gh.prs[0]!.number
    const answered = (await res.json()) as LessonRow
    expect(answered.presentation).toMatchObject({ section: 'waiting', label: `Rule PR open: #${number}` })
    await vi.waitFor(async () => expect(await rowsOf(w, 'needs-you')).toEqual([]), { timeout: 5000 })
    const [row] = await rowsOf(w, 'waiting')
    expect(row?.presentation.label).toBe(`Rule PR open: #${number}`)
    expect(row?.presentation.actions).toEqual([{ op: 'open-pr', href: `https://github.com/${REPO}/pull/${number}` }])
  })
})

describe('the rule PR’s outcome (docketship#4075)', () => {
  it('moves the lesson to `promoted` when the PR merges: its row leaves and a brief stops carrying it', async () => {
    const store = openStore()
    const id = seed(store)
    const story = issue(7, { title: 'Cap the login retry', body: "## Done when\n- `test:` the backoff holds\n\n## Won't\n- Anything else.\n\n## Related\n- none found: x\n" })
    const other = issue(8, { title: 'Cap the upload retry', body: story.body })
    const w = await world(store, { issues: [story, other] })
    expect((await verb(w.rig, 7, 'start')).status).toBe(200)
    expect(w.rig.machines.beta!.launches.at(-1)?.brief).toContain(`${id} ${TITLE}`)
    const pr = await promoted(w, id)

    w.close(pr.number, true)

    await vi.waitFor(() => expect(store.lessons.get(id)?.state).toBe('promoted'), { timeout: 5000 })
    await vi.waitFor(async () => expect(await rowsOf(w)).toEqual([]), { timeout: 5000 })
    expect((await verb(w.rig, 8, 'start')).status).toBe(200)
    expect(w.rig.machines.beta!.launches.at(-1)?.brief).not.toContain(`${id} ${TITLE}`)
  })

  it('returns the lesson to `active` with its counters when the PR closes unmerged, and a new Promote opens a new PR', async () => {
    const store = openStore()
    const id = seed(store)
    const w = await world(store)
    const first = await promoted(w, id)
    const before = store.lessons.get(id)!

    w.close(first.number, false)

    await vi.waitFor(() => expect(store.lessons.get(id)?.state).toBe('active'), { timeout: 5000 })
    expect(store.lessons.get(id)).toMatchObject({ helped: before.helped, harmed: before.harmed, seen: before.seen })
    await vi.waitFor(async () => expect((await rowsOf(w, 'needs-you')).map((row) => row.presentation.label)).toEqual([`Promote to rule: ${TITLE}`]), { timeout: 5000 })
    const second = await promoted(w, id)
    expect(second.number).not.toBe(first.number)
    expect(w.gh.changed(w.gh.prs.at(-1)!.head)).toEqual(['.claude/rules/cap-the-retry-in-one-place.md'])
  })

  it('shows `Promote PR stale: <title>` in needs-you 14 days after Promote, and Promote there keeps the same PR for 14 more days', async () => {
    const store = openStore()
    const id = seed(store)
    const w = await world(store)
    const pr = await promoted(w, id)

    w.advance(14 * DAY - 1000)
    expect((await rowsOf(w)).map((row) => row.presentation.section)).toEqual(['waiting'])
    w.advance(2000)

    await vi.waitFor(async () => expect((await rowsOf(w, 'needs-you')).map((row) => row.presentation.label)).toEqual([`Promote PR stale: ${TITLE}`]), { timeout: 5000 })
    expect((await rowsOf(w, 'needs-you'))[0]?.presentation.decision?.lesson).toMatchObject({ stalePr: { number: pr.number } })
    expect((await promoted(w, id)).number).toBe(pr.number)
    expect(w.gh.prs).toHaveLength(1)
    await vi.waitFor(async () => expect((await rowsOf(w)).map((row) => row.presentation.section)).toEqual(['waiting']), { timeout: 5000 })
  })

  it.each([
    ['a correction harmed the lesson after Promote', 0, (store: HubStore, id: string) => void store.lessons.harm(id, { threadId: 't-late', now: NOW })],
    ['no brief has used the lesson for 90 days', 100 * DAY, () => undefined],
  ])('keeps the stale card while its rule PR is open, even when %s', async (_what, extra, happen) => {
    const store = openStore()
    const id = seed(store)
    const w = await world(store)
    await promoted(w, id)
    happen(store, id)

    w.advance(15 * DAY + extra)

    await vi.waitFor(async () => expect((await rowsOf(w, 'needs-you')).map((row) => row.presentation.label)).toEqual([`Promote PR stale: ${TITLE}`]), { timeout: 5000 })
  })

  it('records the merge on Promote when the webhook never arrived', async () => {
    const store = openStore()
    const id = seed(store)
    const w = await world(store)
    const pr = await promoted(w, id)
    w.gh.prs[0]!.state = 'closed'
    w.gh.prs[0]!.merged = true
    w.advance(15 * DAY)

    const res = await lessonPost(w, id, 'promote')

    expect(res.status, await res.clone().text()).toBe(200)
    expect((await res.json()) as unknown).toMatchObject({ state: 'promoted', pr: { number: pr.number } })
    expect(w.gh.prs).toHaveLength(1)
  })
})

describe('Retire (docketship#4075)', () => {
  it('moves a promotable lesson to `retired` with reason `owner`, and its row leaves', async () => {
    const store = openStore()
    const id = seed(store)
    const w = await world(store)
    expect(await rowsOf(w)).toHaveLength(1)

    const res = await lessonPost(w, id, 'retire')

    expect(res.status, await res.clone().text()).toBe(200)
    expect(await lessonOf(w, id)).toMatchObject({ state: 'retired', retiredWhy: 'owner' })
    await vi.waitFor(async () => expect(await rowsOf(w)).toEqual([]), { timeout: 5000 })
  })

  it('retires from the card’s own button, and the answered row reads done', async () => {
    const store = openStore()
    const id = seed(store)
    const w = await world(store)
    await rowsOf(w)

    const res = await postRow(w.rig, `lesson:${id}`, 'retire-lesson')

    expect(res.status, await res.clone().text()).toBe(200)
    expect(((await res.json()) as LessonRow).presentation).toMatchObject({ section: 'done', actions: [] })
    expect(store.lessons.get(id)).toMatchObject({ state: 'retired', retiredWhy: 'owner' })
  })

  it('closes the open rule PR before it retires a lesson whose PR went stale', async () => {
    const store = openStore()
    const id = seed(store)
    const w = await world(store)
    await promoted(w, id)
    w.advance(15 * DAY)

    expect((await lessonPost(w, id, 'retire')).status).toBe(200)

    expect(w.gh.prs.map((pr) => pr.state)).toEqual(['closed'])
    expect(store.lessons.get(id)).toMatchObject({ state: 'retired', retiredWhy: 'owner' })
    expect(store.lessons.facts(id)?.promotion).toMatchObject({ outcome: 'closed' })
  })

  it('records a rule PR that merged with no webhook as promoted, and refuses to retire the lesson', async () => {
    const store = openStore()
    const id = seed(store)
    const w = await world(store)
    await promoted(w, id)
    w.gh.prs[0]!.state = 'closed'
    w.gh.prs[0]!.merged = true

    const res = await lessonPost(w, id, 'retire')

    expect(res.status, await res.clone().text()).toBe(409)
    expect(store.lessons.get(id)).toMatchObject({ state: 'promoted', retiredWhy: null })
    expect(store.lessons.facts(id)?.promotion).toMatchObject({ outcome: 'merged' })
  })

  it('refuses to retire a promoted lesson', async () => {
    const store = openStore()
    const id = seed(store)
    store.lessons.setState(id, 'promoted')
    const w = await world(store)

    expect((await lessonPost(w, id, 'retire')).status).toBe(409)
    expect(store.lessons.get(id)?.state).toBe('promoted')
  })

  it('clears the retire reason when a later add flips the lesson back to proposed', () => {
    const store = openStore()
    const old = seed(store)
    const newer = store.lessons.add({ title: 'Newer', text: 'Newer.', repo: REPO, paths: [], source: {}, state: 'active', now: NOW }).lesson.id
    store.lessons.retire(old, { why: 'owner' })

    store.lessons.add({ title: TITLE, text: `${TITLE}.`, repo: REPO, paths: [], source: {}, state: 'proposed', supersedes: newer, now: NOW })

    expect(store.lessons.get(old)).toMatchObject({ state: 'proposed', retiredWhy: null })
  })
})

/** `docketship lesson rows --check` against the served hub; `fetchWith` stands in for the CLI's `fetch`. Records the method of every request it makes. */
async function rowsCheck(w: World, fetchWith: typeof fetch = fetch): Promise<{ code: number; out: string[]; err: string[]; methods: string[] }> {
  const out: string[] = []
  const err: string[] = []
  const methods: string[] = []
  const deps: HubCliDeps = {
    env: { DOCKETSHIP_HUB_URL: w.rig.hub.url, DOCKETSHIP_API_TOKEN: 'test-token' },
    fetch: (input, init) => {
      methods.push(init?.method ?? 'GET')
      return fetchWith(input, init)
    },
    out: (line) => void out.push(line),
    err: (line) => void err.push(line),
    pid: 1,
    tmpRoot: tmpDir('lesson-rows-check-'),
    now: () => new Date(NOW),
    newId: () => 'id',
    untilStopped: async () => undefined,
  }
  return { code: await lessonCli(['rows', '--check'], deps), out, err, methods }
}

describe('lesson rows --check (docketship#4075)', () => {
  const seedMix = (store: HubStore): string[] => {
    const owing = [seed(store), seed(store, { title: 'Second lesson at threshold' })]
    seed(store, { title: 'Cross repo lesson', repo: '*' })
    seed(store, { title: 'Four helps only', helped: 4 })
    const retired = seed(store, { title: 'Retired lesson' })
    store.lessons.retire(retired, { why: 'owner' })
    return owing
  }

  it('counts the stored lessons that owe a row, all of them with one, exits 0 and only reads', async () => {
    const store = openStore()
    seedMix(store)
    const w = await world(store)
    const version = store.lessons.version()

    const run = await rowsCheck(w)

    expect(run.out).toEqual(['2 lessons owe a row; 2 have one; 0 do not'])
    expect(run.code).toBe(0)
    expect([...new Set(run.methods)]).toEqual(['GET'])
    expect(store.lessons.version()).toBe(version)
    expect(w.gh.calls).toEqual([])
  })

  it('exits non-zero and names each lesson whose row the hub lacks', async () => {
    const store = openStore()
    const owing = seedMix(store)
    const w = await world(store)
    const noRows: typeof fetch = async (input, init) => (String(input).includes('/api/rows') ? new Response(JSON.stringify({ total: 0, limit: 5000, skip: 0, data: [] }), { headers: { 'Content-Type': 'application/json' } }) : fetch(input, init))

    const run = await rowsCheck(w, noRows)

    expect(run.out).toEqual(['2 lessons owe a row; 0 have one; 2 do not'])
    expect(run.err.join('\n')).toContain(owing.join(', '))
    expect(run.code).toBe(1)
  })

  it('reads every page of the lessons', async () => {
    const store = openStore()
    for (let n = 0; n < 1001; n += 1) store.lessons.add({ title: `Quiet ${n}`, text: `Quiet ${n}.`, repo: REPO, paths: [], source: {}, state: 'active', now: NOW })
    seed(store)

    const run = await rowsCheck(await world(store))

    expect(run.out).toEqual(['1 lessons owe a row; 1 have one; 0 do not'])
  })
})

describe('the repo policy lesson_promote_after (docketship#4585)', () => {
  const OTHER = 'acme/other'

  /** The hub's policy source over two registry repos: `REPO` has a committed `.github/docketship.yml` holding `yaml`, `OTHER` has none. */
  function policyWith(yaml: string): () => PolicySnapshot {
    const parsed = policyFrom(REPO, yaml)
    if (!('policy' in parsed)) throw new Error(parsed.invalid)
    const source = createPolicySource({ projects: () => [{ name: 'app', tracker: `github ${REPO}` }, { name: 'other', tracker: `github ${OTHER}` }], repoFile: (repo) => (repo === REPO ? parsed.policy : null) })
    return () => source.snapshot()
  }
  const lowered = (): (() => PolicySnapshot) => policyWith('lesson_promote_after:\n  helped: 2\n  stories: 2\n')
  const keysOf = async (w: World): Promise<string[]> => (await rowsOf(w, 'needs-you')).map((row) => row.key).sort()

  it('shows the row at the repo threshold, while a repo with no such policy still needs 5 over 3', async () => {
    const store = openStore()
    const atRepoThreshold = seed(store, { helped: 2 })
    seed(store, { title: 'One help only', helped: 1 })
    seed(store, { title: 'Other repo two helps', repo: OTHER, helped: 2 })
    seed(store, { title: 'Other repo four helps', repo: OTHER, helped: 4 })
    const atDefault = seed(store, { title: 'Other repo five helps', repo: OTHER, helped: 5 })

    const w = await world(store, { policy: lowered() })

    expect(await keysOf(w)).toEqual([`lesson:${atRepoThreshold}`, `lesson:${atDefault}`].sort())
  })

  it('accepts Promote at the repo threshold and refuses it below the default in a repo with no such policy', async () => {
    const store = openStore()
    const atRepoThreshold = seed(store, { helped: 2 })
    const elsewhere = seed(store, { title: 'Other repo two helps', repo: OTHER, helped: 2 })
    const w = await world(store, { policy: lowered() })

    const pr = await promoted(w, atRepoThreshold)
    const refused = await lessonPost(w, elsewhere, 'promote')

    expect(pr.number).toBe(w.gh.prs[0]!.number)
    expect(refused.status, await refused.clone().text()).toBe(409)
    expect(w.gh.prs).toHaveLength(1)
  })

  it('holds a lesson back until the distinct stories the repo policy asks for', async () => {
    const store = openStore()
    seed(store, { title: 'Three stories', helped: 3 })
    const enough = seed(store, { title: 'Four stories', helped: 4 })

    const w = await world(store, { policy: policyWith('lesson_promote_after:\n  helped: 2\n  stories: 4\n') })

    expect(await keysOf(w)).toEqual([`lesson:${enough}`])
  })

  it('holds the row and Promote back from a lesson below a raised threshold', async () => {
    const store = openStore()
    const id = seed(store, { helped: 5 })
    const w = await world(store, { policy: policyWith('lesson_promote_after:\n  helped: 8\n  stories: 3\n') })

    expect(await keysOf(w)).toEqual([])
    expect((await lessonPost(w, id, 'promote')).status).toBe(409)
    expect(w.gh.prs).toEqual([])
  })

  it('answers each lesson with the threshold of its repo', async () => {
    const store = openStore()
    const here = seed(store, { helped: 2 })
    const elsewhere = seed(store, { title: 'Other repo two helps', repo: OTHER, helped: 2 })
    const w = await world(store, { policy: lowered() })

    expect(await lessonOf(w, here)).toMatchObject({ promoteAfter: { helped: 2, stories: 2 } })
    expect(await lessonOf(w, elsewhere)).toMatchObject({ promoteAfter: { helped: 5, stories: 3 } })
  })

  it('has `lesson rows --check` count a lesson that owes a row at its repo threshold, and name it when the row is missing', async () => {
    const store = openStore()
    const owing = seed(store, { helped: 2 })
    seed(store, { title: 'Other repo two helps', repo: OTHER, helped: 2 })
    const w = await world(store, { policy: lowered() })
    const noRows: typeof fetch = async (input, init) => (String(input).includes('/api/rows') ? new Response(JSON.stringify({ total: 0, limit: 5000, skip: 0, data: [] }), { headers: { 'Content-Type': 'application/json' } }) : fetch(input, init))

    const present = await rowsCheck(w)
    const missing = await rowsCheck(w, noRows)

    expect(present.out).toEqual(['1 lessons owe a row; 1 have one; 0 do not'])
    expect(present.code).toBe(0)
    expect(missing.out).toEqual(['1 lessons owe a row; 0 have one; 1 do not'])
    expect(missing.err.join('\n')).toContain(owing)
    expect(missing.code).toBe(1)
  })
})
