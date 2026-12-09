// The hub writes a row's `core` transition to the row log again (docketship#2850 deleted the bridge's `onRows` call to `observeCore`, so nothing wrote one after 2026-11-10).
// The rows service observes each derive's full row set once, through the one row log `createRowWrites` builds. The log is read through the route `docketship explain` reads on a hub.
import { hostname } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { createRowLog } from '../../packages/hub/src/rows/row-log.ts'
import { readRowLogArchive, type ArchivedEntry } from '../../packages/hub/src/rows/row-log-archive.ts'
import { withKeyPrefix } from '../../packages/hub/src/prefixed-store.ts'
import { startHubServer, type HubServeOptions, type RunningHub } from '../../packages/hub/src/serve.ts'
import { githubInputsOf } from '../../packages/hub/src/github-inputs-live.ts'
import { storiesClosedBy } from '../../packages/hub/src/ci-check.ts'
import type { AutomationClass } from '../../packages/core/src/automation-owner.js'
import { openHubStore } from '../../src/adapters/hub-store.ts'
import type { HubStore } from '../../src/ports/hub-store.ts'
import { createHubMirrorStore } from '../../packages/hub/src/hub-mirror-store.ts'
import { deriveRows } from '../../src/core/derive.ts'
import type { Row } from '../../src/core/model.ts'
import type { MirrorIssue, MirrorPr } from '../../src/github-mirror/types.js'
import type { TokenBroker } from '../../src/github-app/token-broker.js'
import { createPickerMirrorSource } from '../../src/github-mirror/adapters/picker-source.js'
import { createStateStoreMirrorStore } from '../../src/github-mirror/state-store-mirror.js'
import type { Delivery, DeliverySink, DeliverySource } from '../../src/producer/runtime/deliveries.js'
import { createMemoryStateStore } from '../../src/state/memory-state-store.js'
import type { StateStore } from '../../src/state/state-store.js'
import { auth as rigAuth, keyOf as rigKeyOf, rig, stopRigs, verb } from '../helpers/hub-rig.js'
import { tmpDir } from '../helpers/tmp.js'

// Every row log the hub builds is the real one; this wrapper only records how many were built, each row set `observeCore` received and each cause `noteCause` received.
const seen = vi.hoisted(() => ({ logs: 0, observed: [] as Array<readonly unknown[]>, noted: [] as Array<{ scope: unknown; cause: unknown }> }))
vi.mock('../../packages/hub/src/rows/row-log.ts', async (importOriginal) => {
  const real = await importOriginal<{ createRowLog: typeof createRowLog }>()
  return {
    ...real,
    createRowLog: (...args: Parameters<typeof createRowLog>): ReturnType<typeof createRowLog> => {
      seen.logs += 1
      const log = real.createRowLog(...args)
      return { ...log, observeCore: (rows) => { seen.observed.push(rows); log.observeCore(rows) }, noteCause: (scope, cause) => { seen.noted.push({ scope, cause }); log.noteCause(scope, cause) } }
    },
  }
})

const TOKEN = 'test-hub-token'
const REPO = 'acme/app'
const STORY = `story:${REPO}#7`
const OTHER = `story:${REPO}#8`
const auth = { Authorization: `Bearer ${TOKEN}` }
const broker: TokenBroker = { kind: 'app', tokenFor: async () => 'ghs_fake', cachedTokenFor: () => null, scopedTokenFor: async () => ({ token: 'ghs_fake', expiresAt: 4_000_000_000_000, cached: false }) }

const issue = (number: number, extra: Record<string, unknown> = {}) => ({ number, title: `Story ${number}`, state: 'OPEN' as const, stateReason: null, body: '## Done when\n- [ ] it works\n', url: `https://github.com/${REPO}/issues/${number}`, updatedAt: '2026-11-05T10:00:00Z', labels: ['story'], parent: null, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [], ...extra })
/** Story 7 with no parent epic reads `no epic`; under an epic it reads something else. */
const orphan = issue(7)
const underEpic = [issue(7, { parent: { number: 1, state: 'OPEN', labels: ['epic'] } }), issue(1, { labels: ['epic'] })]

/** The mirror's writer over `raw`; with `hubStore` the issues and PRs go to it alone, as a hub that has one holds them (docketship#5579). */
const mirrorOf = (raw: StateStore, hubStore?: HubStore) => {
  const stateMirror = createStateStoreMirrorStore({ store: withKeyPrefix(raw, 'hub:') })
  const mirror = createPickerMirrorSource({ store: hubStore === undefined ? stateMirror : createHubMirrorStore(hubStore, () => undefined) })
  return (issues: Array<ReturnType<typeof issue>>) => mirror.save(REPO, { etag: null, graph: { repo: REPO, defaultBranch: 'develop', issues } })
}

const hubs: RunningHub[] = []
afterEach(async () => {
  for (const hub of hubs.splice(0)) await hub.stop()
})
beforeEach(() => {
  seen.logs = 0
  seen.observed = []
  seen.noted = []
})

const startHub = async (store: StateStore, extra: Partial<HubServeOptions> = {}): Promise<RunningHub> => {
  const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store, broker, repos: () => [REPO], allowCommands: true, log: () => undefined, ...extra })
  hubs.push(hub)
  return hub
}

/** A hub restarts over the store its predecessor wrote; the memory store's `close` would clear it, so the first hub gets one that keeps what it holds. */
const keeping = (store: StateStore): StateStore => ({ ...store, close: async () => undefined })

interface LoggedCause { kind: string; ref: string; at: string; detail?: string }
interface LoggedTransition { at: string; layer: string; kind: string; entry: { before: { label: string; section: string } | null; after: { label: string; section: string }; window?: { since: string | null; until: string }; cause?: LoggedCause[] } }
interface LoggedAttempt { at: string; layer: string; kind: string; entry: { op: string; requestId: string; outcome: string } }
const rowOf = async (hub: RunningHub, key: string): Promise<{ presentation: { label: string } }> => (await fetch(`${hub.url}/api/rows/${encodeURIComponent(key)}`, { headers: auth })).json() as Promise<{ presentation: { label: string } }>
/** The route `docketship explain` reads on a hub. */
const logOf = async (hub: RunningHub, key: string): Promise<LoggedTransition[]> => ((await (await fetch(`${hub.url}/api/rows/${encodeURIComponent(key)}/log`, { headers: auth })).json()) as { entries: LoggedTransition[] }).entries

/** The log is written behind the derive, so a read waits for the entries it expects. */
async function logWhen(hub: RunningHub, key: string, count: number): Promise<LoggedTransition[]> {
  let entries = await logOf(hub, key)
  for (let attempt = 0; attempt < 100 && entries.length < count; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    entries = await logOf(hub, key)
  }
  return entries
}

describe('the hub writes core transitions to the row log', () => {
  it('logs one transition with the label before and after when a story\'s label changes between two derives', async () => {
    const raw = createMemoryStateStore()
    const save = mirrorOf(raw)
    await save([orphan])
    const hub = await startHub(raw)
    expect((await rowOf(hub, STORY)).presentation.label).toBe('no epic')
    // The first look at a row logs it with no `before`.
    expect(await logWhen(hub, STORY, 1)).toHaveLength(1)
    await save(underEpic)
    const label = (await rowOf(hub, STORY)).presentation.label
    expect(label).not.toBe('no epic')
    const entries = await logWhen(hub, STORY, 2)
    expect(entries.map((e) => `${e.layer} ${e.kind}`)).toEqual(['core transition', 'core transition'])
    const changes = entries.filter((e) => e.entry.before !== null)
    expect(changes).toHaveLength(1)
    expect(changes[0]?.entry.before?.label).toBe('no epic')
    expect(changes[0]?.entry.after.label).toBe(label)
  })

  it('logs no transition for an unchanged row when a second hub starts over the same store', async () => {
    const raw = createMemoryStateStore()
    const save = mirrorOf(raw)
    await save([orphan])
    const first = await startHub(keeping(raw))
    await rowOf(first, STORY)
    expect(await logWhen(first, STORY, 1)).toHaveLength(1)
    await first.stop()
    // Story 8 is new to the second hub; its first-look entry shows the second hub's derive was observed, and story 7, observed in the same call, wrote nothing.
    await save([orphan, issue(8)])
    const second = await startHub(raw)
    await rowOf(second, OTHER)
    expect(await logWhen(second, OTHER, 1)).toHaveLength(1)
    expect(await logOf(second, STORY)).toHaveLength(1)
  })

  it('observes the full row set once per derive on a hub with its automation classes built, from the one row log', async () => {
    const raw = createMemoryStateStore()
    const hubStore = openHubStore({ path: ':memory:' })
    const save = mirrorOf(raw, hubStore)
    await save([orphan])
    const derived: Array<readonly Row[]> = []
    const derive: typeof deriveRows = (...args) => {
      const result = deriveRows(...args)
      derived.push(result.rows)
      return result
    }
    const built = new Set<AutomationClass>()
    const hub = await startHub(raw, {
      hubStore,
      automationOwner: { holds: async () => false },
      builtRunners: built,
      gh: { run: async () => ({ stdout: '', stderr: '' }) },
      githubInputs: githubInputsOf({ projects: () => [], knownEpics: () => undefined }),
      messageInputs: { wakeText: async () => 'wake', endingNudges: false } as never,
      rows: { derive },
    })
    expect([...built]).toEqual(expect.arrayContaining(['github', 'message', 'settle']))
    await rowOf(hub, STORY)
    await save(underEpic)
    await rowOf(hub, STORY)
    expect(derived.length).toBeGreaterThanOrEqual(2)
    expect(seen.observed).toHaveLength(derived.length)
    seen.observed.forEach((rows, i) => {
      expect(rows).toBe(derived[i])
      expect(rows.length).toBeGreaterThan(0)
    })
    expect(seen.logs).toBe(1)
  })
})

// STL-12: the row log and its archive exist on a hub started without `--allow-commands`.
describe('a hub without --allow-commands still logs and archives transitions', () => {
  it('writes the first-look and the label-change transitions to the store log and the archive', async () => {
    const raw = createMemoryStateStore()
    const save = mirrorOf(raw)
    await save([orphan])
    const dir = join(tmpDir('hub-row-log-readonly-'), 'row-log-archive')
    const hub = await startHub(raw, { allowCommands: false, rowLogArchiveDir: dir })
    expect((await rowOf(hub, STORY)).presentation.label).toBe('no epic')
    await save(underEpic)
    const label = (await rowOf(hub, STORY)).presentation.label
    expect(label).not.toBe('no epic')
    const entries = await logWhen(hub, STORY, 2)
    expect(entries.map((e) => `${e.layer} ${e.kind}`)).toEqual(['core transition', 'core transition'])
    expect(entries[1]?.entry).toMatchObject({ before: { label: 'no epic' }, after: { label } })
    const subject = `${REPO}#7`
    let archived = await readRowLogArchive(dir, { subject })
    for (let attempt = 0; attempt < 100 && archived.length < 2; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      archived = await readRowLogArchive(dir, { subject })
    }
    expect(archived.map((line) => `${line.layer} ${line.kind}`)).toEqual(['core transition', 'core transition'])
  })

  it('writes no ledger, queue or prefs record: the hub stays read-only beyond the row log', async () => {
    const raw = createMemoryStateStore()
    await mirrorOf(raw)([orphan])
    const writes: string[] = []
    const watched: StateStore = { ...raw, putRecords: async (set, records) => { writes.push(set); await raw.putRecords(set, records) }, close: async () => undefined }
    const hub = await startHub(watched, { allowCommands: false })
    await rowOf(hub, STORY)
    await logWhen(hub, STORY, 1)
    expect(writes.length).toBeGreaterThan(0)
    expect(writes.every((set) => set.startsWith('rowlog'))).toBe(true)
  })
})

// STL-3: a transition entry names the events that may have caused it. The hub notes a relay delivery and an owner press, and the next derive's entry lists them.
describe('a transition names its candidate causes', () => {
  afterEach(stopRigs)
  const UPDATED = '2026-11-19T10:00:00Z'
  /** The payload of an `issues` delivery that adds the `on-hold` label to story 7. */
  const labeled = (id: string) => ({
    id, repo: REPO, issue: 7, event: 'issues', updatedAt: UPDATED,
    state: {
      action: 'labeled',
      issue: { number: 7, title: 'Story 7', state: 'open', state_reason: null, body: orphan.body, html_url: orphan.url, updated_at: UPDATED, created_at: '2026-11-05T09:00:00Z', closed_at: null, labels: [{ name: 'story' }, { name: 'on-hold' }], user: { login: 'maintainer', type: 'User' }, author_association: 'OWNER' },
      label: { name: 'on-hold' },
      sender: { login: 'maintainer', type: 'User' },
    },
  })
  const relay = (): { source: DeliverySource; deliver(delivery: Delivery): void } => {
    let sink: DeliverySink | undefined
    return { source: { connect: (s) => { sink = s; s.connected([REPO]); return () => undefined } }, deliver: (delivery) => sink?.delivery(delivery) }
  }
  const isTransition = (e: LoggedTransition | LoggedAttempt): e is LoggedTransition => e.kind === 'transition'
  /** Polls the row in 20 ms steps until `done` holds. */
  async function rowWhen(hub: RunningHub, done: (label: string) => boolean): Promise<string> {
    let label = (await rowOf(hub, STORY)).presentation.label
    for (let attempt = 0; attempt < 150 && !done(label); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      label = (await rowOf(hub, STORY)).presentation.label
    }
    return label
  }
  const changes = (entries: readonly LoggedTransition[]): LoggedTransition[] => entries.filter((e) => e.entry.before !== null)

  it('carries the id of the relay delivery that moved the row in the transition\'s cause', async () => {
    const raw = createMemoryStateStore()
    await mirrorOf(raw)(underEpic)
    const { source, deliver } = relay()
    const hub = await startHub(raw, { source })
    const before = (await rowOf(hub, STORY)).presentation.label
    expect(await logWhen(hub, STORY, 1)).toHaveLength(1)
    deliver(labeled('delivery-on-hold-1'))
    expect(await rowWhen(hub, (label) => label !== before)).not.toBe(before)
    const moved = changes(await logWhen(hub, STORY, 2))
    expect(moved).toHaveLength(1)
    expect(moved[0]?.entry.cause).toEqual([expect.objectContaining({ kind: 'webhook', ref: 'delivery-on-hold-1', detail: 'issues' })])
  })

  // STL-12: the hub derives after the delivery is applied, so the transition exists with no page read and is stamped within about a second of the change.
  it('logs the transition of an applied delivery with no row read after it, stamped within 2 seconds of the delivery, with the delivery as its cause', async () => {
    const raw = createMemoryStateStore()
    await mirrorOf(raw)(underEpic)
    const { source, deliver } = relay()
    const hub = await startHub(raw, { source })
    await rowOf(hub, STORY)
    expect(await logWhen(hub, STORY, 1)).toHaveLength(1)
    const deliveredAt = Date.now()
    deliver(labeled('delivery-no-read'))
    // Only the log route is read from here on; it never derives.
    const moved = changes(await logWhen(hub, STORY, 2))
    expect(moved).toHaveLength(1)
    expect(Date.parse(moved[0]?.at ?? '') - deliveredAt).toBeLessThan(2000)
    expect(moved[0]?.entry.cause).toEqual([expect.objectContaining({ kind: 'webhook', ref: 'delivery-no-read' })])
  })

  it('lists a delivery that names no issue on the rows of its repo', async () => {
    const raw = createMemoryStateStore()
    await mirrorOf(raw)(underEpic)
    const { source, deliver } = relay()
    const hub = await startHub(raw, { source })
    const before = (await rowOf(hub, STORY)).presentation.label
    expect(await logWhen(hub, STORY, 1)).toHaveLength(1)
    const { issue: _issue, ...unnamed } = labeled('delivery-repo-only-1')
    deliver(unnamed)
    expect(await rowWhen(hub, (label) => label !== before)).not.toBe(before)
    const moved = changes(await logWhen(hub, STORY, 2))
    expect(moved).toHaveLength(1)
    expect(moved[0]?.entry.cause).toEqual([expect.objectContaining({ kind: 'webhook', ref: 'delivery-repo-only-1' })])
  })

  it('adds the actor to the webhook cause: the sender login and type, and whether the comment is a docketship marker comment', async () => {
    const raw = createMemoryStateStore()
    await mirrorOf(raw)([orphan])
    const { source, deliver } = relay()
    await startHub(raw, { source })
    const comment = (id: string, body: string, sender?: { login: string; type: string }) => ({
      id, repo: REPO, issue: 7, event: 'issue_comment', ...(sender === undefined ? {} : { sender }),
      state: { action: 'created', issue: { number: 7 }, comment: { id: 1, body } },
    })
    deliver(comment('d-marker', '<!-- docketship:status {"status":"active"} -->\nStory status: active.', { login: 'docketship[bot]', type: 'Bot' }))
    deliver(comment('d-plain', 'looks good to me', { login: 'maintainer', type: 'User' }))
    deliver(comment('d-old', '<!-- docketship:status {"status":"active"} -->'))
    for (let attempt = 0; attempt < 150 && seen.noted.length < 6; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20))
    const causeOf = (ref: string) => (seen.noted.find((n) => (n.cause as { ref: string }).ref === ref)?.cause ?? {}) as Record<string, unknown>
    expect(causeOf('d-marker').actor).toEqual({ login: 'docketship[bot]', type: 'Bot', marker: true })
    expect(causeOf('d-plain').actor).toEqual({ login: 'maintainer', type: 'User', marker: false })
    expect('actor' in causeOf('d-old')).toBe(false)
  })

  it('notes a delivery under its repo, its issue (<repo>#<issue>) and its pull request (pr:<repo>#<pr>), with the delivery id and event', async () => {
    const raw = createMemoryStateStore()
    await mirrorOf(raw)([orphan])
    const { source, deliver } = relay()
    await startHub(raw, { source })
    deliver({ id: 'delivery-pr-1', repo: REPO, issue: 7, pr: 9, event: 'pull_request' })
    for (let attempt = 0; attempt < 150 && seen.noted.length < 3; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20))
    const cause = expect.objectContaining({ kind: 'webhook', ref: 'delivery-pr-1', detail: 'pull_request', at: expect.any(String) })
    expect(seen.noted).toEqual([
      { scope: { repo: REPO }, cause },
      { scope: { subject: `${REPO}#7` }, cause },
      { scope: { subject: `pr:${REPO}#9` }, cause },
    ])
  })

  // The rig's story 7 is ready and lists Start, so a snooze moves it to the snoozed section with no thread.
  it('carries the press\'s request id in the cause of the transition a snooze caused, equal to the attempt entry\'s request id', async () => {
    const r = await rig()
    const key = rigKeyOf(7)
    const logUrl = `${r.hub.url}/api/rows/${encodeURIComponent(key)}/log`
    const log = async (): Promise<Array<LoggedTransition | LoggedAttempt>> => ((await (await fetch(logUrl, { headers: rigAuth })).json()) as { entries: Array<LoggedTransition | LoggedAttempt> }).entries
    const rowSection = async (): Promise<string> => ((await (await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(key)}`, { headers: rigAuth })).json()) as { presentation: { section: string } }).presentation.section
    expect(await rowSection()).toBe('ready')
    for (let attempt = 0; attempt < 150 && (await log()).length < 1; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20))
    expect(await log()).toHaveLength(1)
    // A press that fails writes nothing, so it is no candidate cause of the transition the next press makes.
    expect((await verb(r, 7, 'snooze', { requestId: 'req-snooze-bad', until: '2020-01-01T00:00:00.000Z' })).status).toBe(400)
    expect((await verb(r, 7, 'snooze', { requestId: 'req-snooze-1' })).status).toBe(200)
    let entries = await log()
    for (let attempt = 0; attempt < 150 && !entries.some((e) => isTransition(e) && e.entry.before !== null); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      await rowSection()
      entries = await log()
    }
    const moved = changes(entries.filter(isTransition))
    expect(moved).toHaveLength(1)
    expect(moved[0]?.entry.after.section).toBe('snoozed')
    const attempts = entries.filter((e): e is LoggedAttempt => e.kind === 'attempt' && e.layer === 'action')
    expect(attempts.map((a) => `${a.entry.requestId} ${a.entry.outcome}`)).toEqual(['req-snooze-bad failed', 'req-snooze-1 accepted'])
    const accepted = attempts.find((a) => a.entry.outcome === 'accepted')
    expect(moved[0]?.entry.cause).toEqual([expect.objectContaining({ kind: 'op', ref: accepted?.entry.requestId, detail: 'snooze' })])
  })

  it('gives a transition no event named for, cause [] and a window that ends at its own time', async () => {
    const raw = createMemoryStateStore()
    const save = mirrorOf(raw)
    await save([orphan])
    const hub = await startHub(raw)
    await rowOf(hub, STORY)
    expect(await logWhen(hub, STORY, 1)).toHaveLength(1)
    await save(underEpic)
    await rowOf(hub, STORY)
    const moved = changes(await logWhen(hub, STORY, 2))
    expect(moved).toHaveLength(1)
    expect(moved[0]?.entry.cause).toEqual([])
    expect(moved[0]?.entry.window?.until).toBe(moved[0]?.at)
    expect(typeof moved[0]?.entry.window?.since).toBe('string')
  })
})

// STL-4: a hub started with `rowLogArchiveDir` also writes each entry to the daily archive, which the store's cap and queue cannot trim.
describe('the hub archives its row log entries', () => {
  it('writes a transition line to the archive after a story\'s label changes, and readRowLogArchive reads it back', async () => {
    const raw = createMemoryStateStore()
    const save = mirrorOf(raw)
    await save([orphan])
    const dir = join(tmpDir('hub-row-log-archive-'), 'row-log-archive')
    const hub = await startHub(raw, { rowLogArchiveDir: dir })
    expect((await rowOf(hub, STORY)).presentation.label).toBe('no epic')
    await save(underEpic)
    const label = (await rowOf(hub, STORY)).presentation.label
    expect(label).not.toBe('no epic')
    const subject = `${REPO}#7`
    // The archive is written behind the derive, so a read waits for the two lines it expects.
    let archived = await readRowLogArchive(dir, { subject })
    for (let attempt = 0; attempt < 100 && archived.length < 2; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      archived = await readRowLogArchive(dir, { subject })
    }
    expect(archived.map((line) => `${line.layer} ${line.kind} ${line.subject} ${line.host}`)).toEqual([`core transition ${subject} ${hostname()}`, `core transition ${subject} ${hostname()}`])
    expect(archived[0]?.entry.before).toBeNull()
    expect(archived[1]?.entry).toMatchObject({ before: { label: 'no epic' }, after: { label } })
    // The store's log holds the same two entries at the same times.
    expect((await logWhen(hub, STORY, 2)).map((e) => e.at)).toEqual(archived.map((line) => line.at))
  })
})

// STL-6: a relay delivery that carries a completed check run writes one `ci` entry to the archive: the check's duration, its PR as subject, and the stories the PR closes when the hub knows them.
describe('the hub archives completed check runs', () => {
  const PR = 9
  const prSubject = `pr:${REPO}#${PR}`
  // PR 9 closes story 7 and epic 1; only the story is a story the PR closes.
  const openPr: MirrorPr = { number: PR, title: 'Story 7', state: 'open', draft: false, headSha: 'sha9', headRef: 'story/7-x', baseRef: 'develop', updatedAt: '2026-11-19T09:00:00Z', labels: [], checks: 'pending', body: 'Closes #7\nCloses #1' }
  // STL-13: PR 10 closes story 8 and PR 11 closes stories 7 and 8; a check run GitHub lists on several PRs counts for the stories of each, once per story.
  const secondPr: MirrorPr = { ...openPr, number: 10, title: 'Story 8', headSha: 'sha10', headRef: 'story/8-x', body: 'Closes #8' }
  const thirdPr: MirrorPr = { ...openPr, number: 11, title: 'Stories 7 and 8', headSha: 'sha11', headRef: 'story/7-8-x', body: 'Closes #7\nCloses #8' }
  // Hub items as the mirror's dual write stores them: an issue with no edges, and a PR with one `closes` edge per "Closes #N" in its body.
  const storeRepoOf = REPO.toLowerCase()
  const issueItem = (_repo: string, issue: MirrorIssue) => ({ repo: storeRepoOf, number: issue.number, data: issue, edges: [] })
  const prItem = (_repo: string, pr: MirrorPr, _defaultBranch: string) => ({ repo: storeRepoOf, number: pr.number, data: pr, edges: [...(pr.body ?? '').matchAll(/Closes #(\d+)/g)].map((m) => ({ kind: 'closes' as const, to: `${storeRepoOf}#${m[1]}` })) })
  const issueOf = (number: number, label: string): MirrorIssue => ({ number, title: `Issue ${number}`, state: 'open', stateReason: null, body: '', url: `https://github.com/${REPO}/issues/${number}`, updatedAt: '2026-11-19T09:00:00Z', labels: [{ name: label, color: '0e8a16' }], comments: [] })
  const relay = (): { source: DeliverySource; deliver(delivery: Delivery): void } => {
    let sink: DeliverySink | undefined
    return { source: { connect: (s) => { sink = s; s.connected([REPO]); return () => undefined } }, deliver: (delivery) => sink?.delivery(delivery) }
  }
  /** The `check_run` state patch the relay carries for the event, with the fields a completed run has. */
  const checkRun = (over: Record<string, unknown> = {}) => ({
    id: 501, name: 'build', status: 'completed', conclusion: 'success', head_sha: 'sha9', started_at: '2026-11-19T10:00:00Z', completed_at: '2026-11-19T10:05:30Z', pull_requests: [{ number: PR }], ...over,
  })
  const delivered = (id: string, over: Record<string, unknown> = {}, extra: Partial<Delivery> = {}): Delivery => ({ id, repo: REPO, event: 'check_run', state: { action: 'completed', check_run: checkRun(over) }, ...extra })

  /**
   * A hub over a mirror (Redis stand-in) that holds story 7, epic 1 and PR 9, and over a hub store that holds the same records plus story 8, archiving to a new directory. `mirror` writes to the mirror alone.
   * `withStore: false` starts the hub with no hub store.
   */
  async function archivingHub(over: { withStore?: boolean; closingStories?: HubServeOptions['closingStories'] } = {}): Promise<{ dir: string; hub: RunningHub; deliver(delivery: Delivery): void; hubStore: HubStore; mirror: ReturnType<typeof createStateStoreMirrorStore> }> {
    const raw = createMemoryStateStore()
    await mirrorOf(raw)(underEpic)
    const mirror = createStateStoreMirrorStore({ store: withKeyPrefix(raw, 'hub:') })
    await mirror.savePrs(REPO, [openPr], [PR], [])
    const hubStore = openHubStore({ path: ':memory:' })
    // The repo's default branch decides which PR bodies close a story, and the hub reads it from SQLite (docketship#5591).
    hubStore.mirror.putMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
    hubStore.transaction((tx) => {
      tx.upsert('issues', [issueOf(1, 'epic'), issueOf(7, 'story'), issueOf(8, 'story')].map((issue) => issueItem(REPO, issue)))
      tx.upsert('prs', [prItem(REPO, openPr, 'develop'), prItem(REPO, secondPr, 'develop'), prItem(REPO, thirdPr, 'develop')])
    })
    const dir = join(tmpDir('hub-ci-archive-'), 'row-log-archive')
    const { source, deliver } = relay()
    const hub = await startHub(raw, { source, rowLogArchiveDir: dir, ...(over.withStore === false ? {} : { hubStore }), ...(over.closingStories === undefined ? {} : { closingStories: over.closingStories }) })
    return { dir, hub, deliver, hubStore, mirror }
  }
  /** The archive's `ci` entries once `count` of them are there (the archive is written behind the delivery), or what it holds after two seconds. */
  async function checksWhen(dir: string, count: number): Promise<ArchivedEntry[]> {
    let found: ArchivedEntry[] = []
    for (let attempt = 0; attempt < 100 && found.length < count; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      found = (await readRowLogArchive(dir)).filter((line) => line.layer === 'ci')
    }
    return found
  }
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 150))

  it('writes one ci check entry with the check\'s duration, its PR as subject and the story the PR closes', async () => {
    const { dir, deliver } = await archivingHub()
    deliver(delivered('delivery-check-1'))
    const checks = await checksWhen(dir, 1)
    expect(checks).toEqual([
      {
        at: '2026-11-19T10:05:30Z',
        subject: prSubject,
        layer: 'ci',
        kind: 'check',
        host: hostname(),
        entry: { name: 'build', startedAt: '2026-11-19T10:00:00Z', completedAt: '2026-11-19T10:05:30Z', conclusion: 'success', durationMs: 330_000, deliveryId: 'delivery-check-1', closes: [`${REPO}#7`] },
      },
    ])
  })

  // The cost of the closes lookup: one push completes 10 to 30 check runs, and a read of the whole mirror (every covered repo's issues and PRs) per delivery is the hub's CPU problem (reqts/hub-event-derive.md).
  it('looks a burst of 20 completed checks of one PR up in the hub store, once per check, and each entry carries the same closes, the story and not the epic', async () => {
    // The lookup is injected: the archive reaches the hub store through this reader alone, so its reads are the calls counted here.
    const lookups: Array<[string, number]> = []
    const { dir, deliver, hubStore } = await archivingHub({ closingStories: (repo, pr) => { lookups.push([repo, pr]); return storiesClosedBy(hubStore, repo, pr) } })
    deliver(delivered('delivery-warm'))
    expect(await checksWhen(dir, 1)).toHaveLength(1)
    for (let i = 0; i < 20; i += 1) deliver(delivered(`delivery-burst-${i}`, { completed_at: `2026-11-19T10:${String(10 + i).padStart(2, '0')}:00Z` }))
    const checks = await checksWhen(dir, 21)
    expect(checks).toHaveLength(21)
    expect(checks.map((line) => (line.entry as { closes: string[] }).closes)).toEqual(Array.from({ length: 21 }, () => [`${REPO}#7`]))
    expect(lookups).toEqual(Array.from({ length: 21 }, () => [REPO, PR]))
  })

  it('reads closes as the hub store holds them when each check completes, so an edit to the PR between two checks shows in the second entry', async () => {
    const { dir, deliver, hubStore, mirror } = await archivingHub()
    deliver(delivered('delivery-before-edit'))
    expect(await checksWhen(dir, 1)).toHaveLength(1)
    // The edit reaches the mirror and, through the hub's dual write, the hub store.
    const edited = { ...openPr, body: 'Closes #8' }
    await mirror.savePrs(REPO, [edited], [PR], [])
    hubStore.transaction((tx) => tx.upsert('prs', [prItem(REPO, edited, 'develop')]))
    deliver(delivered('delivery-after-edit', { completed_at: '2026-11-19T10:07:00Z' }))
    const checks = await checksWhen(dir, 2)
    expect(checks.map((line) => (line.entry as { closes: string[] }).closes)).toEqual([[`${REPO}#7`], [`${REPO}#8`]])
  })

  it('counts a check run listed on several PRs for the stories of every PR, once per story, under the first PR as subject', async () => {
    const { dir, deliver } = await archivingHub()
    deliver(delivered('delivery-two-prs', { pull_requests: [{ number: PR }, { number: 10 }] }))
    deliver(delivered('delivery-three-prs', { pull_requests: [{ number: 10 }, { number: PR }, { number: 11 }], completed_at: '2026-11-19T10:07:00Z' }))
    const checks = await checksWhen(dir, 2)
    expect(checks.map((line) => [line.subject, (line.entry as { closes: string[] }).closes])).toEqual([[prSubject, [`${REPO}#7`, `${REPO}#8`]], [`pr:${REPO}#10`, [`${REPO}#8`, `${REPO}#7`]]])
  })

  it('adds the delivery\'s own PR to the PRs the payload lists', async () => {
    const { dir, deliver } = await archivingHub()
    deliver(delivered('delivery-own-and-listed', { pull_requests: [{ number: 10 }] }, { pr: PR }))
    const [entry] = await checksWhen(dir, 1)
    expect(entry?.subject).toBe(prSubject)
    expect((entry?.entry as { closes: string[] }).closes).toEqual([`${REPO}#7`, `${REPO}#8`])
  })

  it('archives the check with closes [] and its duration when the hub has no hub store to look the PR up in', async () => {
    const { dir, deliver } = await archivingHub({ withStore: false })
    deliver(delivered('delivery-no-store'))
    const [entry] = await checksWhen(dir, 1)
    expect(entry?.entry).toMatchObject({ durationMs: 330_000, closes: [] })
  })

  it('writes the entry with closes [] for a PR the hub does not know', async () => {
    const { dir, deliver } = await archivingHub()
    deliver(delivered('delivery-check-unknown-pr', { pull_requests: [{ number: 12 }] }))
    const [entry] = await checksWhen(dir, 1)
    expect(entry?.subject).toBe(`pr:${REPO}#12`)
    expect(entry?.entry).toMatchObject({ durationMs: 330_000, closes: [] })
  })

  it('takes the PR from the delivery when the payload names none, and falls back to a repo subject when no PR is named at all', async () => {
    const { dir, deliver } = await archivingHub()
    deliver(delivered('delivery-check-delivery-pr', { pull_requests: [] }, { pr: PR }))
    deliver(delivered('delivery-check-no-pr', { pull_requests: [], completed_at: '2026-11-19T10:07:00Z' }))
    const checks = await checksWhen(dir, 2)
    expect(checks.map((line) => [line.subject, (line.entry as { closes: string[] }).closes])).toEqual([[prSubject, [`${REPO}#7`]], [`repo:${REPO}`, []]])
  })

  it.each([
    ['a check run that is still in progress, whatever completed_at says', { status: 'in_progress', conclusion: null }],
    ['a check run with no completed_at', { completed_at: null }],
    ['a check run whose started_at is not a time', { started_at: 'yesterday' }],
    ['a check run that completes before it starts', { started_at: '2026-11-19T10:10:00Z' }],
  ])('writes nothing for %s', async (_name, over) => {
    const { dir, deliver } = await archivingHub()
    deliver(delivered('delivery-check-bad', over))
    deliver(delivered('delivery-check-good'))
    const checks = await checksWhen(dir, 1)
    await settle()
    const after = (await readRowLogArchive(dir)).filter((line) => line.layer === 'ci')
    expect(checks.map((line) => (line.entry as { deliveryId: string }).deliveryId)).toEqual(['delivery-check-good'])
    expect(after).toHaveLength(1)
  })

  it('writes nothing for a delivery with no check_run, as an issues delivery has none', async () => {
    const { dir, deliver } = await archivingHub()
    deliver({ id: 'delivery-issue-1', repo: REPO, issue: 7, event: 'issues', state: { action: 'labeled', issue: { number: 7 } } })
    deliver(delivered('delivery-check-after-issue'))
    expect(await checksWhen(dir, 1)).toHaveLength(1)
    await settle()
    expect((await readRowLogArchive(dir)).filter((line) => line.layer === 'ci')).toHaveLength(1)
  })
})
