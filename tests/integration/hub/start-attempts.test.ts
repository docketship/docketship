// reqts/parallel-attempts.md, "Start N attempts launches the group within the story budget" (docketship#4101): `POST /api/rows/{id}:start-attempts` launches 2 to 4 threads, one per
// attempt subject, on separate branches, worktrees and models. A real hub with fake agents over the WebSocket agent link. No test spawns `gh` or reaches T3.
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { createHubMirrorStore } from '../../../packages/hub/src/hub-mirror-store.ts'
import type { HubStore } from '../../../src/ports/hub-store.js'
import type { StateStore } from '../../../src/state/state-store.js'
import { auth, iso, keyOf, rig, stopRigs, threadOf, verb, type Rig, type Sent } from '../../helpers/hub-rig.js'
import { withKeyPrefix } from '../../../packages/hub/src/prefixed-store.ts'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorPr } from '../../../src/github-mirror/types.js'
import { createStoryBudget } from '../../../src/budget/story-budget.js'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.js'
import { subjectOf } from '../../../src/core/work.js'
import { storyNumberOfBranch } from '../../../src/core/story-branch.js'

afterEach(stopRigs)

const REPO = 'acme/app'
const STORY = keyOf(7)
const MODELS = [
  { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' },
  { instanceId: 'claudeAgent', model: 'claude-opus-5-5' },
  { instanceId: 'claudeAgent_example-org', model: 'claude-sonnet-5-5' },
]

interface LaunchRow { threadId: string; subjectKey: string; kind: string; errorCode: string | null; args?: { attempt?: { branch: string; model: string; index: number; count: number; story: string } } }

const launchRows = async (r: Rig): Promise<LaunchRow[]> => (Object.values(await r.ledger.getAllRecords('launch')) as LaunchRow[]).sort((a, b) => (a.subjectKey < b.subjectKey ? -1 : 1))

const sentLaunches = (r: Rig): Sent[] => Object.values(r.machines).flatMap((m) => m.launches)

async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean): Promise<T> {
  let value = await read()
  for (let attempt = 0; attempt < 150 && !done(value); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    value = await read()
  }
  return value
}

const start = (r: Rig, models: unknown[] = MODELS): Promise<Response> => verb(r, 7, 'start-attempts', { models })

const budgetOf = (r: Rig) => createStoryBudget({ limits: () => ({ launches: 8, turns: 50, hours: 72 }), store: r.raw, now: () => new Date('2026-11-06T12:00:00.000Z'), park: async () => undefined, holder: 'test', warn: () => undefined })

const rowOf = async (r: Rig, key: string) => (await (await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(key)}`, { headers: auth })).json()) as {
  state: { kind: string; work?: { kind: string }; facts?: { kind: string; detail?: string } }
  presentation: { section: string; label: string; actions: Array<{ op: string }>; replyTo?: { threadId: string; index: number }; decision?: { question: string } }
  attempts?: Array<{ index: number; subject: string; threadId: string; branch: string; model: string; work: { kind: string }; pr: string | null }>
}

describe('docketship#4101: start-attempts', () => {
  it('answers 202, and the story row reads starting with 3 attempt sub-rows and the ledger holds 3 launch rows', async () => {
    const r = await rig()
    const res = await start(r)

    const body = (await res.json()) as Awaited<ReturnType<typeof rowOf>>
    expect(res.status, JSON.stringify(body)).toBe(202)
    expect(body.state.work?.kind).toBe('starting')
    expect(body.presentation).toMatchObject({ section: 'running', label: '3 attempts running' })
    expect(body.attempts?.map((a) => a.index)).toEqual([1, 2, 3])
    expect(body.attempts?.map((a) => a.model)).toEqual(MODELS.map((m) => m.model))
    expect(body.attempts?.map((a) => a.work.kind)).toEqual(['starting', 'starting', 'starting'])

    const sent = await until(() => sentLaunches(r), (l) => l.length >= 3)
    const rows = await launchRows(r)
    expect(rows.map((l) => l.subjectKey)).toEqual([1, 2, 3].map((i) => `attempt:${REPO}#7/a${i}`))
    expect(rows.map((l) => l.kind)).toEqual(['start', 'start', 'start'])
    const branches = rows.map((l) => l.args?.attempt?.branch ?? '')
    branches.forEach((branch, i) => {
      expect(branch.endsWith(`-a${i + 1}`), branch).toBe(true)
      expect(storyNumberOfBranch(branch)).toBe(7)
    })
    expect(rows.map((l) => l.args?.attempt?.model)).toEqual(MODELS.map((m) => m.model))
    expect(new Set(rows.map((l) => l.threadId)).size).toBe(3)
    for (const l of rows) expect(subjectOf(l.threadId)).toBe(l.subjectKey)

    const bySubject = [...sent].sort((a, b) => ((a.launch?.subjectKey ?? '') < (b.launch?.subjectKey ?? '') ? -1 : 1))
    expect(bySubject.map((l) => l.worktree?.branch)).toEqual(branches)
    expect(bySubject.map((l) => l.modelSelection)).toEqual(MODELS)
    // The agent derives a worktree directory from the story id and title, so each attempt names its own, or all three would share one checkout.
    const targets = bySubject.map((l) => (l.worktree?.prepare as { target?: { branch: string; dirName: string } } | undefined)?.target)
    expect(targets.map((t) => t?.branch)).toEqual(branches)
    expect(new Set(targets.map((t) => t?.dirName)).size).toBe(3)

    // Each launch counts once against the story.
    expect((await budgetOf(r).spend(STORY)).launches).toBe(3)
  })

  it('answers 409 naming the shortfall when the window lacks room, and writes no launch row and no new window', async () => {
    const r = await rig()
    for (let i = 0; i < 6; i += 1) await budgetOf(r).recordLaunch(STORY, `earlier-${i}`)
    const before = await budgetOf(r).spend(STORY)

    const res = await start(r)

    expect(res.status).toBe(409)
    expect(((await res.json()) as { message: string }).message).toContain('needs 3 launches, 2 left')
    expect(await launchRows(r)).toEqual([])
    expect(sentLaunches(r)).toEqual([])
    expect(await budgetOf(r).spend(STORY)).toEqual(before)
  })

  it('launches a group that exactly fills the room left', async () => {
    const r = await rig()
    for (let i = 0; i < 5; i += 1) await budgetOf(r).recordLaunch(STORY, `earlier-${i}`)

    expect((await start(r)).status).toBe(202)
    await until(() => budgetOf(r).spend(STORY), (s) => s.launches === 8)
    expect((await budgetOf(r).spend(STORY)).launches).toBe(8)
  })

  it('refuses a second start-attempts and a plain start while the group is running, and launches nothing more', async () => {
    const r = await rig()
    expect((await start(r)).status).toBe(202)
    await until(() => sentLaunches(r), (l) => l.length >= 3)

    expect((await start(r)).status).toBe(409)
    expect((await verb(r, 7, 'start')).status).toBe(409)
    expect((await verb(r, 7, 'start-new')).status).toBe(409)

    expect(sentLaunches(r)).toHaveLength(3)
    expect(await launchRows(r)).toHaveLength(3)
  })

  it('lets only one of two concurrent presses launch a group', async () => {
    const r = await rig()
    const statuses = (await Promise.all([start(r), start(r)])).map((res) => res.status).sort()

    expect(statuses).toEqual([202, 409])
    await until(() => sentLaunches(r), (l) => l.length >= 3)
    expect(await launchRows(r)).toHaveLength(3)
  })

  it('answers 400 for 1 model or 5 models and launches nothing', async () => {
    const r = await rig()

    expect((await start(r, MODELS.slice(0, 1))).status).toBe(400)
    expect((await start(r, [...MODELS, ...MODELS.slice(0, 2)])).status).toBe(400)
    expect((await start(r, [MODELS[0], { instanceId: 'claudeAgent', model: 'no-such-model' }])).status).toBe(400)

    expect(sentLaunches(r)).toEqual([])
    expect(await launchRows(r)).toEqual([])
  })

  it('answers 409 and launches nothing when the thread cap lacks room for the whole group', async () => {
    const r = await rig({ maxThreads: 3 })

    const res = await start(r)

    expect(res.status).toBe(409)
    expect(((await res.json()) as { message: string }).message).toContain('needs 3 thread slots, 2 free')
    expect(sentLaunches(r)).toEqual([])
    expect(await launchRows(r)).toEqual([])
  })

  it('answers 403 and sends nothing when the hub is read-only', async () => {
    const r = await rig({ allowCommands: false })

    expect((await start(r)).status).toBe(403)
    expect(sentLaunches(r)).toEqual([])
  })

  it('keeps the group when one agent refuses its launch: the other attempts run and the failed one reads failed', async () => {
    const r = await rig()
    for (const machine of Object.values(r.machines)) machine.answer = (command) => (command.launch?.subjectKey.endsWith('/a2') === true ? { error: { code: 'internal', message: 'boom' } } : { threadId: command.threadId ?? 'x' })

    expect((await start(r)).status).toBe(202)

    const row = await until(() => rowOf(r, STORY), (v) => v.attempts?.[1]?.work.kind === 'failed')
    expect(row.attempts?.map((a) => a.work.kind)).toEqual(['starting', 'failed', 'starting'])
    expect(row.presentation.label).toBe('3 attempts running')
    expect((await verb(r, 7, 'start')).status).toBe(409)
  })

  it('tells each attempt thread to write Refs #7 and carries neither duplicate-PR rule', async () => {
    const r = await rig()
    expect((await start(r)).status).toBe(202)
    const sent = await until(() => sentLaunches(r), (l) => l.length >= 3)

    expect(sent).toHaveLength(3)
    for (const launch of sent) {
      const brief = launch.brief ?? ''
      const index = launch.launch?.subjectKey.split('/a').at(-1)
      expect(brief).toContain(`attempt ${index} of 3`)
      expect(brief).toContain(launch.worktree?.branch ?? 'no branch')
      expect(brief).toContain('The PR body must contain: Refs #7.')
      expect(brief).not.toContain('Closes #7')
      expect(brief).not.toContain('do not start a second')
      expect(brief).not.toContain('the lower number wins')
    }
  })

  it('keeps both duplicate-PR rules and Closes #7 in a plain Start brief', async () => {
    const r = await rig()
    expect((await verb(r, 7, 'start')).status).toBe(200)
    const [launch] = await until(() => sentLaunches(r), (l) => l.length >= 1)

    expect(launch?.brief).toContain('The PR body must contain: Closes #7.')
    expect(launch?.brief).toContain('do not start a second')
    expect(launch?.brief).toContain('the lower number wins')
    expect(launch?.brief).not.toContain('attempt 1 of')
  })

  it('stops every running attempt from the story row', async () => {
    const r = await rig()
    expect((await start(r)).status).toBe(202)
    await until(() => sentLaunches(r), (l) => l.length >= 3)
    const ids = (await launchRows(r)).map((l) => l.threadId)
    r.machines.beta?.push(ids.map((threadId, i) => threadOf(7, 'p-beta', { threadId, runs: [{ status: 'running', ordinal: 1, requestedAt: iso('2026-11-06T11:59:30Z'), runId: `run-a${i + 1}` }] })))
    await until(() => rowOf(r, STORY), (v) => v.attempts?.every((a) => a.work.kind === 'working') === true)

    const res = await verb(r, 7, 'stop')

    expect(res.status, await res.clone().text()).toBeLessThan(300)
    expect(r.machines.beta?.inbox.filter((m) => m.kind === 'interrupt').map((m) => m.threadId).sort()).toEqual([...ids].sort())
  })

  it('presents needs-you for the attempt that asks, and Reply and Open reach that attempt\'s thread, not a working sibling\'s (docketship#4210)', async () => {
    const r = await rig()
    expect((await start(r)).status).toBe(202)
    await until(() => sentLaunches(r), (l) => l.length >= 3)
    const ids = (await launchRows(r)).map((l) => l.threadId)
    const run = (i: number) => [{ status: 'running' as const, ordinal: 1, requestedAt: iso('2026-11-06T11:59:30Z'), runId: `run-a${i + 1}` }]
    r.machines.beta?.push(ids.map((threadId, i) => threadOf(7, 'p-beta', { threadId, runs: run(i), ...(i === 1 ? { openUserInput: { text: 'Keep the old column?', askedAt: iso('2026-11-06T11:59:40Z') } } : {}) })))

    const row = await until(() => rowOf(r, STORY), (v) => v.presentation.section === 'needs-you')
    expect(row.presentation).toMatchObject({ section: 'needs-you', need: 'answer', replyTo: { threadId: ids[1], index: 2 } })
    expect(row.presentation.label).toContain('Attempt 2')
    expect(row.presentation.label).toContain('Keep the old column?')
    // docketship#4666: the asking row offers Discuss and carries a card that names the attempt and its question.
    expect(row.presentation.actions.map((a) => a.op)).toContain('discuss')
    expect(row.presentation.decision?.question).toContain('Attempt 2')
    expect(row.presentation.decision?.question).toContain('Keep the old column?')
    // groupWork ranks `working` above `asking`, so the story row's own thread is a working sibling's.
    expect(row.attempts?.map((a) => a.work.kind)).toEqual(['working', 'asking', 'working'])

    const inbox = r.machines.beta?.inbox ?? []
    const reply = await verb(r, 7, 'reply', { text: 'Keep it.' })
    expect(reply.status, await reply.clone().text()).toBe(200)
    expect(inbox.filter((m) => m.kind === 'message').map((m) => [m.threadId, m.text])).toEqual([[ids[1], 'Keep it.']])

    expect((await verb(r, 7, 'open')).status).toBe(200)
    expect(inbox.filter((m) => m.kind === 'open').map((m) => m.threadId)).toEqual([ids[1]])
  })

  it('presents section running while no attempt asks, and Reply goes to the story row\'s own thread (docketship#4210)', async () => {
    const r = await rig()
    expect((await start(r)).status).toBe(202)
    await until(() => sentLaunches(r), (l) => l.length >= 3)
    const ids = (await launchRows(r)).map((l) => l.threadId)
    r.machines.beta?.push(ids.map((threadId, i) => threadOf(7, 'p-beta', { threadId, runs: [{ status: 'running', ordinal: 1, requestedAt: iso('2026-11-06T11:59:30Z'), runId: `run-a${i + 1}` }] })))

    const row = await until(() => rowOf(r, STORY), (v) => v.attempts?.every((a) => a.work.kind === 'working') === true)
    expect(row.presentation).toMatchObject({ section: 'running', label: '3 attempts running' })
    expect(row.presentation).not.toHaveProperty('replyTo')
    expect((await verb(r, 7, 'reply', { text: 'go on' })).status).toBe(200)
    expect(r.machines.beta?.inbox.filter((m) => m.kind === 'message')).toHaveLength(1)
  })

  it('holds the merge of an open attempt PR in a low-risk repo while the group is not kept', async () => {
    const r = await rig({ policy: { [REPO]: { ...DEFAULT_REPO_POLICY, risk: 'low' } } })
    expect((await start(r)).status).toBe(202)
    await until(() => sentLaunches(r), (l) => l.length >= 3)
    const branch = (await launchRows(r))[0]?.args?.attempt?.branch ?? ''

    // Two PRs alike but for the head branch: neither closes an issue, both are green. They reach the hub as a webhook's PRs do: saved, then named in the mirror's change log.
    const pr = (number: number, headRef: string): MirrorPr => ({ number, title: `feat: ${number}`, state: 'open', draft: false, baseRef: 'develop', headRef, headSha: String(number % 10).repeat(40), updatedAt: '2026-11-06T11:59:00Z', labels: [], checks: 'success', body: 'Refs #7', ext: { url: `https://github.com/${REPO}/pull/${number}`, mergeable: 'MERGEABLE', closingIssues: [], body: 'Refs #7', reviewDecision: null, files: [], filesTruncated: false } })
    const mirror = createStateStoreMirrorStore({ store: withKeyPrefix(r.raw, 'hub:') })
    await mirror.savePrs(REPO, [pr(41, branch), pr(42, 'chore/plain')], [41, 42], [])
    await mirror.appendChange({ repo: REPO, kind: 'prs', numbers: [41, 42], removed: [] })

    const prRow = (number: number) => rowOf(r, `pr:${REPO}#${number}`)
    const attemptPr = await until(() => prRow(41), (v) => v.state?.facts !== undefined)
    const plainPr = await until(() => prRow(42), (v) => v.state?.facts !== undefined)
    expect(JSON.stringify(attemptPr.state.facts)).toContain('attempt 1 of story #7, not kept')
    expect(attemptPr.state.facts?.kind).toBe('needs-review')
    expect(JSON.stringify(plainPr.state.facts)).not.toContain('attempt')
    expect(plainPr.state.facts?.kind).not.toBe('needs-review')

    const story = await until(() => rowOf(r, STORY), (v) => v.attempts?.[0]?.pr !== null)
    expect(story.attempts?.map((a) => a.pr)).toEqual([`${REPO}#41`, null, null])
    // The attempt PR names the story by its branch, and the row stays the group's.
    expect(story.presentation.label).toBe('3 attempts running')
  })
})

/** docketship#4211: a second group on one story names branches no earlier attempt used, so a new attempt never starts on an old attempt's commits. */
describe('docketship#4211: a second attempt group', () => {
  it('launches each attempt of a second group on a branch no earlier attempt used, cut from the base branch, and the story and the merge hold still read from it', async () => {
    let clock = Date.parse('2026-11-06T12:00:00.000Z')
    const r = await rig({ hubOver: { now: () => clock, rows: { now: () => new Date(clock), policy: () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, risk: 'low' } } }) } } })
    expect((await start(r)).status).toBe(202)
    await until(() => sentLaunches(r), (l) => l.length >= 3)
    const first = await launchRows(r)
    const firstThreads = first.map((l) => l.threadId)
    const firstBranches = first.map((l) => l.args?.attempt?.branch ?? '')

    // Every attempt of the first group ends with no PR, so the group reads abandoned and Start lists again.
    r.machines.beta?.push(firstThreads.map((threadId, i) => threadOf(7, 'p-beta', { threadId, settledAt: iso('2026-11-06T12:30:00Z'), runs: [{ status: 'completed', ordinal: 1, requestedAt: iso('2026-11-06T11:59:30Z'), runId: `run-g1-a${i + 1}` }] })))
    clock = Date.parse('2026-11-06T13:00:00.000Z')
    await until(() => rowOf(r, STORY), (v) => v.presentation.label === 'Attempts abandoned')
    const sentBefore = sentLaunches(r).length

    const res = await start(r)
    expect(res.status, await res.clone().text()).toBe(202)
    await until(() => sentLaunches(r), (l) => l.length >= sentBefore + 3)

    const second = (await launchRows(r)).filter((l) => !firstThreads.includes(l.threadId))
    expect(second).toHaveLength(3)
    const secondBranches = second.map((l) => l.args?.attempt?.branch ?? '')
    secondBranches.forEach((branch, i) => {
      expect(firstBranches, branch).not.toContain(branch)
      expect(branch.endsWith(`-a${i + 1}`), branch).toBe(true)
      expect(storyNumberOfBranch(branch), branch).toBe(7)
    })
    expect(new Set([...firstBranches, ...secondBranches]).size).toBe(6)

    // The agent is told to cut each new branch from the configured base: its target names no remote branch and no start ref.
    const newest = sentLaunches(r).filter((l) => !firstThreads.includes(l.threadId ?? ''))
    expect(newest).toHaveLength(3)
    const targets = newest.sort((a, b) => ((a.launch?.subjectKey ?? '') < (b.launch?.subjectKey ?? '') ? -1 : 1)).map((l) => (l.worktree?.prepare as { target?: { branch: string; dirName: string; remote?: boolean; from?: string } } | undefined)?.target)
    expect(targets.map((t) => t?.branch)).toEqual(secondBranches)
    expect(targets.every((t) => t?.remote === undefined && t?.from === undefined)).toBe(true)
    const firstDirs = sentLaunches(r).filter((l) => firstThreads.includes(l.threadId ?? '')).map((l) => (l.worktree?.prepare as { target?: { dirName: string } } | undefined)?.target?.dirName)
    expect(new Set([...firstDirs, ...targets.map((t) => t?.dirName)]).size).toBe(6)

    // An open PR on a new attempt's branch is held, as one of the first group's is.
    const pr: MirrorPr = { number: 51, title: 'feat: 51', state: 'open', draft: false, baseRef: 'develop', headRef: secondBranches[0]!, headSha: '5'.repeat(40), updatedAt: '2026-11-06T12:59:00Z', labels: [], checks: 'success', body: 'Refs #7', ext: { url: `https://github.com/${REPO}/pull/51`, mergeable: 'MERGEABLE', closingIssues: [], body: 'Refs #7', reviewDecision: null, files: [], filesTruncated: false } }
    const mirror = createStateStoreMirrorStore({ store: withKeyPrefix(r.raw, 'hub:') })
    await mirror.savePrs(REPO, [pr], [51], [])
    await mirror.appendChange({ repo: REPO, kind: 'prs', numbers: [51], removed: [] })
    const prRow = await until(() => rowOf(r, `pr:${REPO}#51`), (v) => v.state?.facts !== undefined && v.state.facts.kind !== 'checking')
    expect(JSON.stringify(prRow.state.facts)).toContain('attempt 1 of story #7, not kept')
  })
})

/** The live hub serves rows from its SQLite store through the incremental derive, which re-derives only the subjects a change names. */
describe('docketship#4101: attempts on the incremental derive', () => {
  const mirrorOver = (raw: StateStore, hubStore: HubStore) => createHubMirrorStore(hubStore, () => undefined)

  it('moves the story row as its attempt launches, threads and PRs change', async () => {
    const hubStore = openHubStore({ path: ':memory:' })
    let raw: StateStore | undefined
    const r = await rig({ mirrorOf: (store) => mirrorOver((raw = store), hubStore), hubOver: { hubStore, incrementalDerive: true }, policy: { [REPO]: { ...DEFAULT_REPO_POLICY, risk: 'low' } } })
    expect((await rowOf(r, STORY)).attempts).toBeUndefined()

    expect((await start(r)).status).toBe(202)
    expect((await rowOf(r, STORY)).attempts?.map((a) => a.work.kind)).toEqual(['starting', 'starting', 'starting'])
    await until(() => sentLaunches(r), (l) => l.length >= 3)

    // One attempt thread's change alone moves the story row.
    const rows = await launchRows(r)
    r.machines.beta?.push([threadOf(7, 'p-beta', { threadId: rows[1]!.threadId, runs: [{ status: 'running', ordinal: 1, requestedAt: iso('2026-11-06T11:59:30Z'), runId: 'run-a2' }] })])
    const working = await until(() => rowOf(r, STORY), (v) => v.attempts?.[1]?.work.kind === 'working')
    expect(working.attempts?.map((a) => a.work.kind)).toEqual(['starting', 'working', 'starting'])
    expect(working.state.work?.kind).toBe('working')

    // A PR that closes nothing moves the story row by its head branch.
    const pr: MirrorPr = { number: 41, title: 'feat: 41', state: 'open', draft: false, baseRef: 'develop', headRef: rows[0]!.args!.attempt!.branch, headSha: '1'.repeat(40), updatedAt: '2026-11-06T11:59:00Z', labels: [], checks: 'success', body: 'Refs #7', ext: { url: `https://github.com/${REPO}/pull/41`, mergeable: 'MERGEABLE', closingIssues: [], body: 'Refs #7', reviewDecision: null, files: [], filesTruncated: false } }
    const mirror = mirrorOver(raw!, hubStore)
    await mirror.savePrs(REPO, [pr], [41], [])
    await mirror.appendChange({ repo: REPO, kind: 'prs', numbers: [41], removed: [] })
    const story = await until(() => rowOf(r, STORY), (v) => v.attempts?.[0]?.pr !== null)
    expect(story.attempts?.map((a) => a.pr)).toEqual([`${REPO}#41`, null, null])
    const prRow = await until(() => rowOf(r, `pr:${REPO}#41`), (v) => v.state?.facts !== undefined)
    expect(JSON.stringify(prRow.state.facts)).toContain('attempt 1 of story #7, not kept')
  })
})
