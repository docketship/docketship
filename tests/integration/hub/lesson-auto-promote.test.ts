// docketship#4855 (reqts/lessons.md § A lesson past the threshold promotes with no press): where a repo's story policy resolves `merge: true` and the repo has autostart, the launch runner starts one
// promote thread per promotable lesson, in an autostart slot, and the lesson reads `promoting`. Everything runs against the served hub over HTTP, with a temp SQLite store, fake agents on the real
// agent link, a fake GitHub (tests/helpers/fake-rule-pr-gh.ts) and webhook deliveries from a fake relay. No test spawns `gh` or reaches T3.
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { DEFAULT_REPO_POLICY, type PolicySnapshot, type RepoPolicy } from '../../../src/core/model.ts'
import type { HubStore } from '../../../src/ports/hub-store.ts'
import type { DeliverySink, DeliverySource } from '../../../src/producer/runtime/deliveries.ts'
import { fakeRulePrGh, type FakeRulePrGh } from '../../helpers/fake-rule-pr-gh.ts'
import { REPO, issue, rig, stopRigs, threadOf, type Rig } from '../../helpers/hub-rig.js'
import { tmpDir } from '../../helpers/tmp.ts'

vi.setConfig({ testTimeout: 30_000 })

const DAY = 86_400_000
const NOW = Date.parse('2026-11-06T12:00:00.000Z')
const HELD_REPO = 'acme/held'
const auth = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' }
const RULE = '.claude/rules/cap-the-retry-in-one-place.md'
const BRANCH = 'lesson/cap-the-retry-in-one-place-l-1'

afterEach(async () => {
  await stopRigs()
})

const openStore = (): HubStore => openHubStore({ path: join(tmpDir('lesson-auto-'), 'hub.db') })

function seed(store: HubStore, title: string, repo = REPO): string {
  const { id } = store.lessons.add({ title, text: `${title}.`, repo, paths: ['src/**'], source: { thread: 'dk.3326' }, state: 'active', now: NOW - DAY }).lesson
  for (let n = 0; n < 5; n += 1) {
    const key = `story:${repo}#${100 + n}-${id}`
    store.lessons.carried([id], { threadId: `t-${n}`, story: key, now: NOW - DAY })
    store.lessons.credit(key, { now: NOW - DAY })
  }
  return id
}

/** A repo whose story policy resolves `merge: true`, with autostart. */
const autoRepo = (max = 3): RepoPolicy => ({ ...DEFAULT_REPO_POLICY, risk: 'low', autoMerge: true, autostart: { max, labels: ['approved'] } })

interface World {
  rig: Rig
  gh: FakeRulePrGh
  store: HubStore
  pass(): Promise<string[]>
  advance(ms: number): void
  /** The webhook of the thread's rule PR: `opened`, or closed with `merged`. */
  deliver(action: 'opened' | 'closed', pr: { number: number; branch: string; merged?: boolean }): void
}

async function world(store: HubStore, options: { policy?: PolicySnapshot; maxThreads?: number; files?: Record<string, string>; /** The runners' own timer period; default parked, so a test drives each pass. */ tickMs?: number } = {}): Promise<World> {
  const gh = fakeRulePrGh(REPO, options.files ?? {})
  const policy = options.policy ?? { repos: { [REPO]: autoRepo() } }
  let clock = NOW
  let sink: DeliverySink | undefined
  const source: DeliverySource = { connect: (s) => { sink = s; s.connected([REPO]); return () => undefined } }
  const r = await rig({
    gh: { run: (args) => gh.run(args) },
    // Story 8's thread runs on beta, so its row holds one thread slot.
    issues: [issue(8)],
    repos: [REPO, HELD_REPO],
    ...(options.maxThreads === undefined ? {} : { maxThreads: options.maxThreads }),
    hubOver: { hubStore: store, source, now: () => clock, automationOwner: { holds: async () => true }, automationTickMs: options.tickMs ?? 3_600_000 },
    rows: { now: () => new Date(clock), policy: () => policy },
  })
  await r.raw.putRecords('prefs', { 'settings:thread-limits': { value: JSON.stringify({ total: { reserveSlots: 0 } }) } })
  const runner = (r.hub as unknown as { launchRunner: { pass(): Promise<{ launched: string[] }> } }).launchRunner
  let delivery = 0
  const deliver: World['deliver'] = (action, pr) => {
    delivery += 1
    const updated = new Date(clock + delivery * 1000).toISOString()
    sink?.delivery({
      id: `rule-pr-${delivery}`, repo: REPO, event: 'pull_request', pr: pr.number, updatedAt: updated,
      state: { action, pull_request: { number: pr.number, title: 'docs(rules): promote', state: action === 'closed' ? 'closed' : 'open', draft: false, merged: pr.merged ?? false, body: 'A rule.', head: { sha: 'abc1234', ref: pr.branch }, base: { ref: 'develop' }, updated_at: updated, created_at: updated, html_url: `https://github.com/${REPO}/pull/${pr.number}`, user: { login: 'bot' }, labels: [] } },
    })
  }
  return { rig: r, gh, store, pass: async () => (await runner.pass()).launched, advance: (ms) => void (clock += ms), deliver }
}

interface LessonRow {
  key: string
  repo: string
  presentation: { section: string; need?: string; label: string }
}

const rowsOf = async (w: World, section?: string): Promise<LessonRow[]> => {
  const res = await fetch(`${w.rig.hub.url}/api/rows?$limit=500${section === undefined ? '' : `&section=${section}`}`, { headers: auth })
  expect(res.status, await res.clone().text()).toBe(200)
  return ((await res.json()) as { data: LessonRow[] }).data.filter((row) => row.key.startsWith('lesson:'))
}

const launches = (w: World) => [...w.rig.machines.beta!.launches, ...w.rig.machines.venus!.launches]
const launchedSubjects = (w: World): string[] => launches(w).map((l) => (l as unknown as { launch: { subjectKey: string } }).launch.subjectKey).sort()

describe('a promotable lesson in a repo that auto-merges (docketship#4855)', () => {
  it('has no needs-you row, launches one promote thread with no press, and reads promoting', async () => {
    const store = openStore()
    const id = seed(store, 'Cap the retry in one place')
    const w = await world(store)
    expect(await rowsOf(w, 'needs-you')).toEqual([])

    expect(await w.pass()).toEqual([`lesson:${id}`])

    expect(launches(w)).toHaveLength(1)
    const sent = launches(w)[0] as unknown as { launch: { subjectKey: string; kind: string }; worktree: { branch: string }; brief: string }
    expect(sent.launch).toEqual({ subjectKey: `lesson:${id}`, kind: 'promote' })
    expect(sent.worktree.branch).toBe(BRANCH)
    expect(sent.brief).toContain(RULE)
    expect(sent.brief).toContain(`docs(rules): promote lesson ${id} to a rule`)
    expect(sent.brief).toContain('Cap the retry in one place.\n')
    expect(sent.brief).toContain('  - "src/**"')
    expect(sent.brief).toContain('YOU CAN SETTLE THIS ISSUE NOW.')
    expect(store.lessons.get(id)?.state).toBe('promoting')
    await vi.waitFor(async () => expect((await rowsOf(w)).map((row) => row.presentation)).toEqual([expect.objectContaining({ section: 'waiting', label: 'Promote thread running: Cap the retry in one place' })]))
    expect(await rowsOf(w, 'needs-you')).toEqual([])
  })

  it('starts no second thread at a later pass while the lesson is promoting', async () => {
    const store = openStore()
    seed(store, 'Cap the retry in one place')
    const w = await world(store)
    await w.pass()

    w.advance(60 * 60_000)
    expect(await w.pass()).toEqual([])

    expect(launches(w)).toHaveLength(1)
  })

  it('keeps the Promote card, and launches nothing, in a repo whose policy does not resolve merge: true', async () => {
    const store = openStore()
    const auto = seed(store, 'Cap the retry in one place')
    const held = seed(store, 'Name the actor in every sentence', HELD_REPO)
    const w = await world(store, { policy: { repos: { [REPO]: autoRepo(), [HELD_REPO]: { ...autoRepo(), risk: 'some' } } } })

    expect((await rowsOf(w, 'needs-you')).map((row) => [row.key, row.presentation.need])).toEqual([[`lesson:${held}`, 'promote']])
    await w.pass()
    await w.pass()

    expect(launchedSubjects(w)).toEqual([`lesson:${auto}`])
    expect(store.lessons.get(held)?.state).toBe('active')
    expect((await rowsOf(w, 'needs-you')).map((row) => row.key)).toEqual([`lesson:${held}`])
  })

  it.each([
    ['auto_merge off', { autoMerge: false }],
    ['autostart off', { autostart: null }],
  ])('keeps the Promote card with %s', async (_what, over) => {
    const store = openStore()
    const id = seed(store, 'Cap the retry in one place')
    const w = await world(store, { policy: { repos: { [REPO]: { ...autoRepo(), ...over } } } })

    await w.pass()

    expect(launches(w)).toEqual([])
    expect((await rowsOf(w, 'needs-you')).map((row) => row.key)).toEqual([`lesson:${id}`])
  })

  it('keeps the Promote card in a repo that is switched off, where nothing launches', async () => {
    const store = openStore()
    const id = seed(store, 'Cap the retry in one place')
    const w = await world(store)
    await w.rig.raw.putRecords('prefs', { 'repos:disabled': { value: JSON.stringify([REPO]) } })

    await vi.waitFor(async () => expect((await rowsOf(w, 'needs-you')).map((row) => row.key)).toEqual([`lesson:${id}`]), { timeout: 5000 })
    expect(await w.pass()).toEqual([])
    expect(launches(w)).toEqual([])
  })

  it("launches a backlog of promotable lessons under the repo's autostart cap, and counts each running thread against it", async () => {
    const store = openStore()
    const ids = ['One rule', 'Two rule', 'Three rule', 'Four rule'].map((title) => seed(store, title))
    const w = await world(store, { policy: { repos: { [REPO]: autoRepo(3) } } })

    // Story 8 runs, so two of the repo's three slots are free.
    expect(await w.pass()).toEqual([`lesson:${ids[0]}`, `lesson:${ids[1]}`])
    expect((await rowsOf(w, 'waiting')).map((row) => row.presentation.label)).toContain('Promote queued: Three rule')

    // The two promote threads run: the repo's cap stays full.
    const threads = launches(w).map((sent) => {
      const { threadId, launch } = sent as unknown as { threadId: string; launch: { subjectKey: string } }
      return { ...threadOf(8, 'p-beta'), threadId, title: `Promote ${launch.subjectKey}`, branch: null }
    })
    w.rig.machines.beta!.push(threads)
    await vi.waitFor(async () => {
      const page = (await (await fetch(`${w.rig.hub.url}/api/threads?$limit=100`, { headers: auth })).json()) as { data: Array<{ threadId: string }> }
      expect(page.data.map((t) => t.threadId)).toEqual(expect.arrayContaining(threads.map((t) => t.threadId)))
    })
    w.advance(10 * 60_000)
    expect(await w.pass()).toEqual([])

    // One ends its turn: its slot frees and the next lesson launches.
    w.rig.machines.beta!.push([{ ...threads[0]!, runs: [{ status: 'completed', ordinal: 1, requestedAt: '2026-11-06T11:58:30.000Z', runId: 'done' }], settledAt: '2026-11-06T12:05:00.000Z' }])
    await vi.waitFor(async () => expect(await w.pass()).toEqual([`lesson:${ids[2]}`]), { timeout: 5000 })
  })

  it('launches nothing when the thread cap is full', async () => {
    const store = openStore()
    seed(store, 'Cap the retry in one place')
    const w = await world(store, { maxThreads: 1 })

    expect(await w.pass()).toEqual([])
    expect(store.lessons.facts('L-1')?.lesson.state).toBe('active')
  })

  it("names the rule file with the lesson id when the base already holds the plain path", async () => {
    const store = openStore()
    seed(store, 'Cap the retry in one place')
    const w = await world(store, { files: { [RULE]: 'an older rule' } })

    await w.pass()

    expect((launches(w)[0] as unknown as { brief: string }).brief).toContain('.claude/rules/cap-the-retry-in-one-place-l-1.md')
  })

  it("binds the thread's rule PR from its branch, and its merge promotes the lesson", async () => {
    const store = openStore()
    const id = seed(store, 'Cap the retry in one place')
    const w = await world(store)
    await w.pass()

    w.deliver('opened', { number: 901, branch: BRANCH })
    await vi.waitFor(async () => {
      await w.pass()
      expect(store.lessons.facts(id)?.promotion).toMatchObject({ pr: { repo: REPO, number: 901 }, rulePath: RULE, outcome: 'open' })
    }, { timeout: 5000 })
    await vi.waitFor(async () => expect((await rowsOf(w)).map((row) => row.presentation.label)).toEqual(['Rule PR open: #901']))

    w.deliver('closed', { number: 901, branch: BRANCH, merged: true })
    await vi.waitFor(() => expect(store.lessons.get(id)?.state).toBe('promoted'), { timeout: 5000 })
  })

  it("settles the promote thread once it ends with the settle block, on the hub's own timers", async () => {
    const store = openStore()
    const id = seed(store, 'Cap the retry in one place')
    const w = await world(store, { tickMs: 50 })
    await vi.waitFor(() => expect(launchedSubjects(w)).toEqual([`lesson:${id}`]), { timeout: 10_000 })
    const sent = launches(w)[0] as unknown as { threadId: string }
    const machine = Object.values(w.rig.machines).find((m) => m.launches.length > 0)!

    machine.push([{
      ...threadOf(8, 'p-beta'), threadId: sent.threadId, title: 'Promote a lesson', branch: BRANCH,
      runs: [{ status: 'completed', ordinal: 1, requestedAt: '2026-11-06T11:58:30.000Z', runId: 'done' }],
      messages: [{ id: 'end', role: 'assistant', createdAt: '2026-11-06T11:59:50.000Z', text: '____________________\nYOU CAN SETTLE THIS ISSUE NOW.\n____________________', streaming: false, createdBy: null }],
    }])

    await vi.waitFor(() => expect(machine.inbox.filter((m) => m.kind === 'settle').map((m) => m.threadId)).toContain(sent.threadId), { timeout: 15_000 })
  })

  it('closes the rule PR a thread opens for a lesson retired while it worked', async () => {
    const store = openStore()
    const id = seed(store, 'Cap the retry in one place')
    const w = await world(store)
    await w.pass()
    const retired = await fetch(`${w.rig.hub.url}/api/lessons/${id}:retire`, { method: 'POST', headers: auth, body: '{}' })
    expect(retired.status, await retired.clone().text()).toBe(200)
    // The thread opens its PR on GitHub, and the delivery reaches the hub.
    w.gh.prs.push({ number: 901, head: BRANCH, base: 'develop', title: 'docs(rules): promote', body: 'A rule.', state: 'open', merged: false })
    w.deliver('opened', { number: 901, branch: BRANCH })

    await vi.waitFor(async () => {
      await w.pass()
      expect(w.gh.prs[0]?.state).toBe('closed')
    }, { timeout: 5000 })
    expect(store.lessons.get(id)?.state).toBe('retired')
  })

  it('promotes the lesson when its PR merges before any pass saw it open', async () => {
    const store = openStore()
    const id = seed(store, 'Cap the retry in one place')
    const w = await world(store)
    await w.pass()

    w.deliver('closed', { number: 902, branch: BRANCH, merged: true })

    await vi.waitFor(() => expect(store.lessons.get(id)?.state).toBe('promoted'), { timeout: 5000 })
  })

  it('starts no second thread after the rule PR closes unmerged: the lesson shows its Promote card', async () => {
    const store = openStore()
    const id = seed(store, 'Cap the retry in one place')
    const w = await world(store)
    await w.pass()
    w.deliver('closed', { number: 903, branch: BRANCH, merged: false })
    await vi.waitFor(() => expect(store.lessons.get(id)?.state).toBe('active'), { timeout: 5000 })

    w.advance(2 * DAY)
    expect(await w.pass()).toEqual([])

    expect(launches(w)).toHaveLength(1)
    await vi.waitFor(async () => expect((await rowsOf(w, 'needs-you')).map((row) => row.key)).toEqual([`lesson:${id}`]))
  })

  it('shows the Promote card, and Promote works, when the thread opened no PR within a day', async () => {
    const store = openStore()
    const id = seed(store, 'Cap the retry in one place')
    const w = await world(store)
    await w.pass()

    w.advance(DAY + 60_000)
    expect(await w.pass()).toEqual([])
    await vi.waitFor(async () => expect((await rowsOf(w, 'needs-you')).map((row) => row.key)).toEqual([`lesson:${id}`]))
    // The stored state goes back too, so briefs carry the lesson again.
    expect(store.lessons.get(id)?.state).toBe('active')

    const res = await fetch(`${w.rig.hub.url}/api/lessons/${id}:promote`, { method: 'POST', headers: auth, body: '{}' })
    expect(res.status, await res.clone().text()).toBe(200)
    expect(w.gh.prs).toHaveLength(1)
  })

  it('retries a launch the agent refused ten minutes later, and gives the lesson its Promote card after three failures', async () => {
    const store = openStore()
    const id = seed(store, 'Cap the retry in one place')
    const w = await world(store)
    for (const machine of Object.values(w.rig.machines)) machine.answer = () => ({ error: { code: 'internal', message: 'T3 is down' } })

    await w.pass()
    // A short outage costs one try: the passes of the next minutes send nothing.
    for (let n = 0; n < 3; n += 1) {
      w.advance(60_000)
      await w.pass()
    }
    expect(launches(w)).toHaveLength(1)

    for (let n = 0; n < 4; n += 1) {
      w.advance(11 * 60_000)
      await w.pass()
    }

    expect(launches(w)).toHaveLength(3)
    await vi.waitFor(async () => expect((await rowsOf(w, 'needs-you')).map((row) => row.key)).toEqual([`lesson:${id}`]))
  })

  it('still closes the rule PR of a lesson retired while its thread was launching', async () => {
    const store = openStore()
    const id = seed(store, 'Cap the retry in one place')
    const w = await world(store)
    w.rig.machines.beta!.answer = (command) => {
      store.lessons.retire(id, { why: 'owner' })
      return { threadId: (command as { threadId: string }).threadId }
    }
    w.rig.machines.venus!.answer = w.rig.machines.beta!.answer
    await w.pass()
    w.gh.prs.push({ number: 901, head: BRANCH, base: 'develop', title: 'docs(rules): promote', body: 'A rule.', state: 'open', merged: false })
    w.deliver('opened', { number: 901, branch: BRANCH })

    await vi.waitFor(async () => {
      await w.pass()
      expect(w.gh.prs[0]?.state).toBe('closed')
    }, { timeout: 5000 })
    expect(store.lessons.get(id)?.state).toBe('retired')
  })
})
