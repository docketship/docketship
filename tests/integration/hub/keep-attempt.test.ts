// reqts/parallel-attempts.md, "Keep this one closes the other PRs and settles their threads" (docketship#4103): `POST /api/rows/{story}:keep-attempt` keeps one attempt of a comparing group:
// it rewrites the kept PR's body to `Closes #N`, closes every other attempt PR, and sends `thread.settle` to every other attempt's thread. A real hub with fake agents over the WebSocket
// agent link and a fake `gh` over one `world`. No test spawns `gh` or reaches T3.
import { issueUpdatedAt } from '../../helpers/fakes/concurrent-issue.js'
import { afterEach, describe, expect, it } from 'vitest'
import { withKeyPrefix } from '../../../packages/hub/src/prefixed-store.ts'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorPr } from '../../../src/github-mirror/types.js'
import { auth, iso, keyOf, rig, stopRigs, threadOf, verb, type Rig } from '../../helpers/hub-rig.js'

afterEach(stopRigs)

const REPO = 'acme/app'
const STORY = keyOf(7)
const MODELS = [
  { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' },
  { instanceId: 'claudeAgent', model: 'claude-opus-5-5' },
  { instanceId: 'claudeAgent_example-org', model: 'claude-sonnet-5-5' },
]
const PRS = [41, 42, 43]

interface LaunchRow { threadId: string; subjectKey: string; createdAt: string; args?: { attempt?: { branch: string; index: number; keptAt?: string } } }
const launchRows = async (r: Rig): Promise<LaunchRow[]> => (Object.values(await r.ledger.getAllRecords('launch')) as LaunchRow[]).sort((a, b) => (a.subjectKey < b.subjectKey ? -1 : 1))

async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean): Promise<T> {
  let value = await read()
  for (let attempt = 0; attempt < 150 && !done(value); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    value = await read()
  }
  return value
}

interface RowView {
  attempts?: Array<{ index: number; threadId: string; pr: string | null; kept?: true; settled?: true }>
  presentation: { label: string; actions: Array<{ op: string }> }
}
const rowOf = async (r: Rig, key: string): Promise<RowView> => (await (await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(key)}`, { headers: auth })).json()) as RowView

/** One fake GitHub: each attempt PR is open with the body an attempt writes, `gh pr close` and the body PATCH change it, and every call is recorded. */
function fakeGh(hooks: { afterRead?: (pr: number, read: number, world: Map<number, { state: 'OPEN' | 'CLOSED'; body: string }>) => void } = {}) {
  const readsOf = new Map<number, number>()
  /** Counts one read of a PR's body, by `pr view` or by the REST issue read, and lets a test land another writer's edit right after it. */
  const afterRead = (number: number): void => {
    readsOf.set(number, (readsOf.get(number) ?? 0) + 1)
    hooks.afterRead?.(number, readsOf.get(number)!, world)
  }
  const world = new Map<number, { state: 'OPEN' | 'CLOSED'; body: string }>(PRS.map((n) => [n, { state: 'OPEN', body: `Attempt ${n}.\n\nRefs #7` }]))
  const calls: string[][] = []
  // docketship#432: the body edit goes through `editBody`, which reads and writes `repos/<r>/issues/<n>`; a PR answers that path.
  const pull = (args: readonly string[]): number => Number(/(?:pulls|issues)\/(\d+)/.exec(args[1] ?? '')?.[1] ?? args[2])
  return {
    world,
    calls,
    closes: (): number[] => calls.filter((c) => c[0] === 'pr' && c[1] === 'close').map((c) => Number(c[2])),
    patches: (): number[] => calls.filter((c) => c[0] === 'api' && c.includes('PATCH')).map((c) => pull(c)),
    async run(args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
      calls.push([...args])
      if (args[0] === 'pr' && args[1] === 'view') {
        const pr = world.get(Number(args[2]))
        if (pr === undefined) throw new Error(`no PR ${args[2]}`)
        const answer = { stdout: JSON.stringify({ state: pr.state, isDraft: false, mergeable: 'MERGEABLE', labels: [], headRefOid: 'a'.repeat(40), baseRefName: 'develop', closingIssuesReferences: [], body: pr.body }), stderr: '' }
        afterRead(Number(args[2]))
        return answer
      }
      if (args[0] === 'pr' && args[1] === 'close') {
        world.get(Number(args[2]))!.state = 'CLOSED'
        return { stdout: '', stderr: '' }
      }
      if (args[0] === 'api' && !args.includes('PATCH') && /issues\/\d+$/.test(args[1] ?? '')) {
        const pr = world.get(pull(args))
        if (pr === undefined) throw new Error(`no PR ${args[1]}`)
        const answer = { stdout: JSON.stringify({ body: pr.body, state: pr.state.toLowerCase(), updated_at: issueUpdatedAt(pr.body, pr.state) }), stderr: '' }
        afterRead(pull(args))
        return answer
      }
      if (args[0] === 'api' && args.includes('PATCH')) {
        const body = args.find((a) => a.startsWith('body='))?.slice('body='.length)
        if (body === undefined) throw new Error('PATCH without a body')
        world.get(pull(args))!.body = body
        return { stdout: '{}', stderr: '' }
      }
      throw new Error(`unexpected gh call: ${args.join(' ')}`)
    },
  }
}

/** A comparing group: three attempts, each ended with a green PR. */
async function comparingGroup(options: { openPrs?: number[]; ghHooks?: Parameters<typeof fakeGh>[0] } = {}): Promise<{ r: Rig; gh: ReturnType<typeof fakeGh>; ids: string[] }> {
  const gh = fakeGh(options.ghHooks)
  const r = await rig({ gh })
  expect((await verb(r, 7, 'start-attempts', { models: MODELS })).status).toBe(202)
  const rows = await until(() => launchRows(r), (l) => l.length >= 3)
  const ids = rows.map((l) => l.threadId)
  const completed = { status: 'completed' as const, ordinal: 1, requestedAt: iso('2026-11-06T11:59:30Z'), runId: 'run-1' }
  const ended = (i: number) => threadOf(7, 'p-beta', { threadId: ids[i]!, title: `Work story 7 (attempt ${i + 1} of 3)`, branch: rows[i]!.args!.attempt!.branch, runs: [completed], messages: [] })
  r.machines.beta!.push([ended(0), ended(1), ended(2)])
  const pr = (number: number, headRef: string): MirrorPr => ({ number, title: `feat: ${number}`, state: 'open', draft: false, baseRef: 'develop', headRef, headSha: String(number % 10).repeat(40), updatedAt: '2026-11-06T11:59:00Z', labels: [], checks: 'success', body: 'Refs #7', ext: { url: `https://github.com/${REPO}/pull/${number}`, mergeable: 'MERGEABLE', closingIssues: [], body: 'Refs #7', reviewDecision: null, files: [], filesTruncated: false } })
  const open = options.openPrs ?? PRS
  const mirror = createStateStoreMirrorStore({ store: withKeyPrefix(r.raw, 'hub:') })
  await mirror.savePrs(REPO, PRS.filter((n) => open.includes(n)).map((n) => pr(n, rows[n - 41]!.args!.attempt!.branch)), open, [])
  await mirror.appendChange({ repo: REPO, kind: 'prs', numbers: open, removed: [] })
  await until(() => rowOf(r, STORY), (v) => v.presentation.label.startsWith('Compare'))
  return { r, gh, ids }
}

/** The webhook GitHub sends when a PR closes: the mirror drops it from the open set, as the hub's read-back does in production. */
async function closedInMirror(r: Rig, numbers: number[]): Promise<void> {
  const mirror = createStateStoreMirrorStore({ store: withKeyPrefix(r.raw, 'hub:') })
  await mirror.savePrs(REPO, [], numbers, numbers)
  await mirror.appendChange({ repo: REPO, kind: 'prs', numbers, removed: numbers })
}

const settles = (r: Rig): string[] => (r.machines.beta?.inbox ?? []).filter((m) => m.kind === 'settle').map((m) => m.threadId ?? '')

describe('docketship#4103: keep-attempt', () => {
  it('keeps attempt 2: closes PRs 1 and 3, settles threads 1 and 3, and writes Closes #7 into the kept PR', async () => {
    const { r, gh, ids } = await comparingGroup()

    const res = await verb(r, 7, 'keep-attempt', { index: 2 })

    expect(res.status, await res.clone().text()).toBe(200)
    expect(gh.closes().sort()).toEqual([41, 43])
    expect(gh.patches()).toEqual([42])
    expect(gh.world.get(42)!.body).toContain('Closes #7')
    expect(gh.world.get(42)!.body).not.toContain('Refs #7')
    expect(gh.world.get(41)!.state).toBe('CLOSED')
    expect(gh.world.get(42)!.state).toBe('OPEN')
    expect(settles(r).sort()).toEqual([ids[0], ids[2]].sort())
    const row = await until(() => rowOf(r, STORY), (v) => v.attempts?.some((a) => a.kept === true) === true)
    expect(row.attempts?.map((a) => [a.index, a.kept === true])).toEqual([[1, false], [2, true], [3, false]])
    // The decision is durable: the kept attempt's launch record names it, and no other record does.
    const records = await launchRows(r)
    expect(records.map((l) => l.args?.attempt?.keptAt !== undefined)).toEqual([false, true, false])
  })

  it('keeps a correction made to the kept PR after the first read of its body, and still writes Closes #7 (docketship#432)', async () => {
    // The correction lands after the first read of PR 42's body that the keep request makes, whichever call reads it.
    let armed = false
    const { r, gh } = await comparingGroup({ ghHooks: { afterRead: (pr, _read, world) => { if (armed && pr === 42) { armed = false; world.get(42)!.body = world.get(42)!.body.replace('Attempt 42.', 'Attempt 42, corrected.') } } } })
    armed = true

    const res = await verb(r, 7, 'keep-attempt', { index: 2 })

    expect(res.status, await res.clone().text()).toBe(200)
    expect(gh.world.get(42)!.body).toContain('Attempt 42, corrected.')
    expect(gh.world.get(42)!.body).toContain('Closes #7')
    expect(gh.world.get(42)!.body).not.toContain('Refs #7')
  })

  it('answers 200 to the same request sent twice and writes no second close, patch or settle once the threads are settled', async () => {
    const { r, gh, ids } = await comparingGroup()
    expect((await verb(r, 7, 'keep-attempt', { index: 2 })).status).toBe(200)
    await closedInMirror(r, [41, 43])
    const settledAt = iso('2026-11-06T12:00:00Z')
    const completed = { status: 'completed' as const, ordinal: 1, requestedAt: iso('2026-11-06T11:59:30Z'), runId: 'run-1' }
    const rows = await launchRows(r)
    r.machines.beta!.push([0, 1, 2].map((i) => threadOf(7, 'p-beta', { threadId: ids[i]!, branch: rows[i]!.args!.attempt!.branch, runs: [completed], messages: [], ...(i === 1 ? {} : { settledAt }) })))
    await until(() => rowOf(r, STORY), (v) => v.attempts?.filter((a) => a.settled === true).length === 2 && v.attempts?.filter((a) => a.pr !== null).length === 1)
    const before = { writes: gh.calls.filter((c) => c[1] === 'close' || c.includes('PATCH')).length, settles: settles(r).length }

    const again = await verb(r, 7, 'keep-attempt', { index: 2 })

    expect(again.status).toBe(200)
    expect(gh.calls.filter((c) => c[1] === 'close' || c.includes('PATCH'))).toHaveLength(before.writes)
    expect(settles(r)).toHaveLength(before.settles)
    expect(gh.closes()).toHaveLength(2)
    expect(gh.patches()).toHaveLength(1)
  })

  it('answers 409 for an attempt with no open PR, and closes and settles nothing', async () => {
    const { r, gh } = await comparingGroup({ openPrs: [41, 42] })

    const res = await verb(r, 7, 'keep-attempt', { index: 3 })

    expect(res.status).toBe(409)
    expect(((await res.json()) as { message: string }).message).toContain('attempt 3')
    expect(gh.calls.filter((c) => c[1] === 'close' || c.includes('PATCH'))).toEqual([])
    expect(settles(r)).toEqual([])
  })

  it('answers 409 for an index the group lacks and for a story with no group', async () => {
    const { r, gh } = await comparingGroup()

    expect((await verb(r, 7, 'keep-attempt', { index: 4 })).status).toBe(409)
    expect((await verb(r, 9, 'keep-attempt', { index: 1 })).status).toBe(409)
    expect(gh.calls.filter((c) => c[1] === 'close' || c.includes('PATCH'))).toEqual([])
  })

  it('leaves the group kept when T3 rejects a settle, shows "settling attempt 3" with a Retry action, and a Retry settles only that thread', async () => {
    const { r, ids } = await comparingGroup()
    r.machines.beta!.failCommand = (command) => (command.kind === 'settle' && command.threadId === ids[2] ? { code: 'run-active', message: 'the thread has an active run' } : undefined)

    const res = await verb(r, 7, 'keep-attempt', { index: 2 })

    expect(res.status, await res.clone().text()).toBe(200)
    await closedInMirror(r, [41, 43])
    // The agent reports thread 1 settled; thread 3 refused its settle and stays unsettled.
    const completed = { status: 'completed' as const, ordinal: 1, requestedAt: iso('2026-11-06T11:59:30Z'), runId: 'run-1' }
    const rows = await launchRows(r)
    r.machines.beta!.push([0, 1, 2].map((i) => threadOf(7, 'p-beta', { threadId: ids[i]!, branch: rows[i]!.args!.attempt!.branch, runs: [completed], messages: [], ...(i === 0 ? { settledAt: iso('2026-11-06T12:00:00Z') } : {}) })))
    const row = await until(() => rowOf(r, STORY), (v) => v.presentation.label === 'settling attempt 3')
    expect(row.presentation.label).toBe('settling attempt 3')
    expect(row.presentation.actions.map((a) => a.op)).toContain('keep-attempt')
    expect(row.attempts?.map((a) => a.kept === true)).toEqual([false, true, false])

    r.machines.beta!.failCommand = () => undefined
    const before = settles(r).length
    const retry = await verb(r, 7, 'keep-attempt', {})

    expect(retry.status, await retry.clone().text()).toBe(200)
    expect(settles(r).slice(before)).toEqual([ids[2]])
  })

  it('answers 403 and sends nothing when the hub is read-only', async () => {
    const r = await rig({ allowCommands: false })

    expect((await verb(r, 7, 'keep-attempt', { index: 1 })).status).toBe(403)
  })

  it('answers 400 for a body that names an index outside 1 to 4', async () => {
    const { r } = await comparingGroup()

    expect((await verb(r, 7, 'keep-attempt', { index: 5 })).status).toBe(400)
  })
})
