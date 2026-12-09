import { readSharedLedger } from '../../../packages/hub/src/index.ts'
import type { MirrorPr } from '../../../src/github-mirror/types.js'
import { queueKeysOf, START_QUEUE_SET } from '../../../src/launch/shared-start-queue.js'
import { agentWait, type Answer, auth, issue, keyOf, post, REPO, rig, type Rig, stopRigs, verb } from '../../helpers/hub-rig.js'
import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(stopRigs)
vi.setConfig({ testTimeout: 30_000 })

// ===== row-launch-ungated.test.ts =====
{
// #896, docketship#1071, ported from the bridge's automation-lead test: only the autostart tick is gated on the automation lease; a button press (Start) is never gated.
// The rig is tests/helpers/hub-rig.ts (a hub plus two fake agents).

describe('rows/{id}:start while another holder owns the automation launch lease', () => {
  it('launches the row, since a button press is not gated on the lease', async () => {
    const r = await rig()
    expect(await r.raw.claimLease('automation:owner:launch', 'another-bridge', 60_000)).toBe(true)
    const res = await verb(r, 7, 'start')
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ key: keyOf(7) })
    expect(r.machines.beta?.launches).toHaveLength(1)
  })
})
}

// ===== row-start-blocked.test.ts =====
{
// docketship#94, ported from the bridge's action test: Start on a story with an open blocked_by dependency answers 409 with the core's reason and launches nothing, and the row
// the page shows holds the blocked story. The rig is tests/helpers/hub-rig.ts (a hub plus two fake agents).

describe('rows/{id}:start on a story with an open blocked_by dependency', () => {
  it('answers 409 with the core reason and launches nothing, and the row reads blocked on the dependency', async () => {
    const r = await rig({ issues: [{ ...issue(7), blockedBy: [{ number: 5, state: 'open' as const }] }] })
    const res = await verb(r, 7, 'start')
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ message: 'start is not available on this row' })
    expect(r.machines.beta?.launches).toEqual([])
    const row = (await (await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(keyOf(7))}`, { headers: auth })).json()) as { state: { facts: unknown }; presentation: { label: string } }
    expect(row.state.facts).toMatchObject({ kind: 'blocked', refs: [`${REPO}#5`] })
    expect(row.presentation.label).toBe('Blocked on #5')
  })
})
}

// ===== row-launch-t3-unreachable.test.ts =====
{
// #477, ported from the bridge's cut-body test: a Start whose T3 read the agent could not finish answers 503 and carries the agent's message, which names the T3 path.
// The agent's T3 client raises that message itself (tests/integration/t3-cut-body.test.ts). The rig is tests/helpers/hub-rig.ts.

const SHELL = '/api/orchestration/shell'

describe('rows/{id}:start when the agent cannot read T3', () => {
  it('answers 503 naming the T3 path, not a bare "terminated"', async () => {
    const r = await rig()
    r.machines.beta!.answer = () => ({ error: { code: 't3-unreachable', message: `T3 request to ${SHELL} failed: terminated` } })
    const res = await verb(r, 7, 'start')
    const text = await res.text()
    expect(res.status).toBe(503)
    expect(text).toContain(SHELL)
    expect(text).not.toBe('terminated')
  })
})
}

// ===== row-launch-environments.test.ts =====
{
// docketship#2273: the `environmentId` a launch press names, for the ids that are not a connected agent's T3 environment: `auto` and `local`. Ported from the bridge's start-remote-environment tests.
// The hub sends both to the default machine (the agent link replaces the bridge's T3 environments, so the hub balances nothing). The rig is tests/helpers/hub-rig.ts.

describe('a launch press that names the environment auto or local', () => {
  it.each(['auto', 'local'])('environmentId %s launches on the default machine with a worktree the agent prepares, and nothing reaches the other machine', async (environmentId) => {
    const r = await rig({ defaultMachine: 'venus' })
    const res = await verb(r, 7, 'start', { environmentId })
    expect(res.status).toBe(200)
    expect(r.machines.beta?.launches).toEqual([])
    expect(r.machines.venus?.launches).toHaveLength(1)
    expect(r.machines.venus?.launches[0]?.worktree).toMatchObject({ strategy: 'new', branch: 'story/E1-7-story-7', prepare: { repo: 'acme/app' } })
  })

  it('an environmentId that no agent reported is a 404 naming the id, and nothing launches', async () => {
    const r = await rig()
    const res = await verb(r, 7, 'start', { environmentId: 'ghost' })
    expect(res.status).toBe(404)
    expect(await res.text()).toContain('ghost')
    expect(r.machines.beta?.launches).toEqual([])
    expect(r.machines.venus?.launches).toEqual([])
  })
})
}

// ===== row-launch-no-issue-url.test.ts =====
{
// docketship#425, ported from the bridge's action test: a launch verb on a row whose url is not an issue url is refused before admission, and the refusal names the missing url.
// The rig is tests/helpers/hub-rig.ts (a hub plus two fake agents).

const BLOB_URL = `https://github.com/${REPO}/blob/develop/docs/goals/epic-E1.md`

describe('a launch verb on a row with no issue url', () => {
  it.each([
    ['start', {}],
    ['answer', {}],
    ['answer-with-text', { text: 'yes' }],
    ['review', {}],
    ['unblock', {}],
  ] as const)('%s answers 4xx naming the missing url and launches no thread', async (name, body) => {
    const r = await rig({ issues: [{ ...issue(7), url: BLOB_URL }] })
    const res = await verb(r, 7, name, body)
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(res.status).toBeLessThan(500)
    expect(JSON.stringify(await res.json())).toContain('no issue url')
    expect(r.machines.beta?.launches).toEqual([])
  })

  it('start on a row whose url is an issue url still launches', async () => {
    const r = await rig({ issues: [issue(7)] })
    expect((await verb(r, 7, 'start')).status).toBe(200)
    expect(r.machines.beta?.launches).toHaveLength(1)
  })
})
}

// ===== row-launch-ack.test.ts =====
{
// A launch press from the page is answered once its launch record is written, not when the agent has created the T3 thread (a loaded machine took 5 to 14 s).
// The agent's success or failure then reaches the row through the launch record. The rig is hub + fake agents over the real agent link (tests/helpers/hub-rig.ts).

const warn = (): void => undefined
const launchesOf = async (r: Awaited<ReturnType<typeof rig>>, story: number) => (await readSharedLedger(r.raw, warn)).launches.filter((l) => l.subjectKey === keyOf(story))

describe('a launch press is acknowledged at once', () => {
  it('answers :start within 1 s while the agent never answers, with the launch record written, and a repeat requestId gets the same answer', async () => {
    const r = await rig()
    r.machines.beta!.answer = () => new Promise<Answer>(() => undefined)
    const started = Date.now()
    const first = await verb(r, 7, 'start', { requestId: 'press-ack-1', ackEarly: true })
    expect(first.status).toBe(200)
    expect(Date.now() - started).toBeLessThan(1000)
    const records = await launchesOf(r, 7)
    expect(records).toHaveLength(1)
    expect(records[0]?.errorCode).toBeNull()
    expect(r.machines.beta?.launches).toHaveLength(1)
    const again = await verb(r, 7, 'start', { requestId: 'press-ack-1', ackEarly: true })
    expect(again.status).toBe(200)
    expect(await again.json()).toEqual(await first.json())
    expect(r.machines.beta?.launches).toHaveLength(1)
  })

  it('marks the row failed when the agent fails after the press was answered', async () => {
    const r = await rig()
    let fail: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { fail = resolve })
    r.machines.beta!.answer = async () => { await gate; return { error: { code: 't3-unreachable', message: 'T3 is not answering' } } }
    expect((await verb(r, 7, 'start', { requestId: 'press-ack-2', ackEarly: true })).status).toBe(200)
    fail()
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const failed = (await launchesOf(r, 7)).filter((l) => l.errorCode === 't3-unreachable')
      if (failed.length > 0) break
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect((await launchesOf(r, 7)).some((l) => l.errorCode === 't3-unreachable')).toBe(true)
    const row = (await (await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(keyOf(7))}`, { headers: auth })).json()) as { presentation: { actions: Array<{ op: string }> } }
    expect(row.presentation.actions.some((a) => a.op === 'retry')).toBe(true)
  })
})
}

// ===== row-launch-config-blocked.test.ts =====
{
// docketship#1045, ported from the bridge's config-blocked tests: a launch T3 refuses because a provider instance is disabled is classed config-blocked, and the rows it blocks
// read one shared reason naming the instance and the project. The retry sweep is an automation tick on a bridge and stays in tests/integration/config-blocked.test.ts.
// The rig is tests/helpers/hub-rig.ts (a hub plus two fake agents).

const PROJECT = '43e16854-1c3e-4981-bb84-b68a6a369e71'
const INSTANCE = 'claudeAgent_example-org'
const disabled = `Provider instance "${INSTANCE}" is disabled for project ${PROJECT}`
const refuseAll = (r: Rig): void => {
  r.machines.beta!.answer = () => ({ error: { code: 'invalid', message: disabled } })
}
interface RowShape { presentation: { section: string; label: string; actions: Array<{ op: string }> }; state: { work?: { why?: string } } }
const readRow = async (r: Rig, story: number): Promise<RowShape> => (await (await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(keyOf(story))}`, { headers: auth })).json()) as RowShape
/** The row once it reads blocked: the hub follows the shared launch set on a 20 ms poll, so the failed launch shows a moment after the press answers. */
async function rowOf(r: Rig, story: number): Promise<RowShape> {
  let row = await readRow(r, story)
  for (let attempt = 0; attempt < 150 && !row.presentation.label.startsWith('Launch blocked'); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    row = await readRow(r, story)
  }
  return row
}

describe('a launch refused for a disabled provider instance', () => {
  it('is classed config-blocked, and its row reads one shared reason naming the instance and the project', async () => {
    const r = await rig()
    refuseAll(r)
    const failed = await verb(r, 7, 'start')
    expect(failed.status).toBeGreaterThanOrEqual(400)
    const launch = (await readSharedLedger(r.raw, () => undefined)).launches.find((l) => l.subjectKey === keyOf(7))
    expect(launch).toMatchObject({ errorCode: 'config-blocked' })
    const row = await rowOf(r, 7)
    expect(row.state.work?.why).toBe('config-blocked')
    expect(row.presentation.section).toBe('waiting')
    expect(row.presentation.label).toBe(`Launch blocked: provider instance "${INSTANCE}" is disabled for project ${PROJECT}`)
    expect(row.presentation.actions.map((a) => a.op)).toEqual(expect.arrayContaining(['retry', 'dismiss', 'open-issue']))
  })

  it('rows blocked by the same instance and project read the same reason', async () => {
    const r = await rig()
    refuseAll(r)
    await verb(r, 7, 'start')
    await verb(r, 9, 'start')
    expect((await rowOf(r, 7)).presentation.label).toBe((await rowOf(r, 9)).presentation.label)
    expect((await rowOf(r, 7)).presentation.label).toContain(INSTANCE)
  })
})
}

// ===== row-launch-offline.test.ts =====
{
// docketship#5006: a launch when a machine is offline. An auto launch whose machine is not connected goes to another connected machine, or waits in the start queue with no failure recorded; a launch reply that
// arrives after the hub's wait ended is recorded, so the row leaves `failed: not-listed`.
// The rig is hub + fake agents over the real agent link (tests/helpers/hub-rig.ts). No test spawns `gh` or reaches T3.

const warn = (): void => undefined
const candidate = (machine: string) => ({ machine, load: machine === 'beta' ? 0.5 : 2, cores: 8, freeMemoryBytes: 64 * 1024 ** 3, pendingStarts: 0, threads: 0, maxThreads: null, maxLoad: 16 })
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const delivered = (seen: () => boolean): Promise<void> => vi.waitFor(() => { expect(seen()).toBe(true) }, { timeout: 10_000, interval: 5 })
async function untilActions(r: Rig, story: number, done: (ops: string[]) => boolean): Promise<string[]> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const row = (await (await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(keyOf(story))}`, { headers: auth })).json()) as { presentation: { actions: Array<{ op: string }> } }
    const ops = row.presentation.actions.map((a) => a.op)
    if (done(ops)) return ops
    await sleep(20)
  }
  throw new Error(`row ${keyOf(story)} never reached the awaited actions`)
}
const launchRecordOf = async (r: Rig, story: number) => (await readSharedLedger(r.raw, warn)).launches.find((l) => l.subjectKey === keyOf(story))

describe('an auto Start while a machine is offline (docketship#5006)', () => {
  it('goes to another connected machine when the machine picked dropped before the command went out', async () => {
    // The pick reads a list that still names beta; the link has already lost it. The pick is logged once, and the list drops beta then, as the link's `connected()` does.
    let betaListed = true
    const r = await rig({
      launchOver: { autoMachines: async () => (betaListed ? [candidate('beta'), candidate('venus')] : [candidate('venus')]) },
      hubOver: { log: (line: string) => { if (line.includes('-> beta')) betaListed = false } },
    })
    r.machines.beta!.disconnect()
    await sleep(150)
    const res = await verb(r, 7, 'start')
    expect(res.status).toBe(200)
    expect(r.machines.beta!.launches).toHaveLength(0)
    expect(r.machines.venus!.launches).toHaveLength(1)
    const record = await launchRecordOf(r, 7)
    expect(record).toEqual(expect.objectContaining({ errorCode: null, machine: 'venus' }))
  })

  it('waits in the start queue, with no failure recorded and no retry spent, when no machine is connected', async () => {
    const r = await rig({ launchOver: { autoMachines: async () => [] } })
    r.machines.beta!.disconnect()
    r.machines.venus!.disconnect()
    await sleep(150)
    const res = await verb(r, 7, 'start')
    expect(res.status).toBeLessThan(300)
    expect(queueKeysOf(await r.raw.getAllRecords(START_QUEUE_SET))).toEqual([keyOf(7)])
    const record = await launchRecordOf(r, 7)
    expect(record === undefined || (record.errorCode === null && record.dismissedAt !== null)).toBe(true)
    const ops = await untilActions(r, 7, () => true)
    expect(ops).not.toContain('retry')
  })
})

describe('a launch reply that arrives after the hub stopped waiting (docketship#5006)', () => {
  it('records the thread, so the row leaves `failed: not-listed`', async () => {
    let clock = Date.parse('2026-11-06T12:00:00.000Z')
    const wait = agentWait()
    const r = await rig({ hubOver: { ...wait.hubOver, now: () => clock, rows: { now: () => new Date(clock) } } })
    let answerLate: (answer: Answer) => void = () => undefined
    r.machines.beta!.answer = () => new Promise<Answer>((resolve) => { answerLate = resolve })
    const press = verb(r, 7, 'start')
    await delivered(() => r.machines.beta!.launches.length === 1)
    wait.advance(wait.ms)
    expect((await press).status).toBe(408)
    clock += 5 * 60_000 + 1_000
    // Past the unsent deadline the row reads `failed: not-listed` and offers Retry.
    await untilActions(r, 7, (ops) => ops.includes('retry'))
    answerLate({ threadId: r.machines.beta!.launches[0]!.threadId! })
    await untilActions(r, 7, (ops) => !ops.includes('retry'))
    const record = await launchRecordOf(r, 7)
    expect(record).toEqual(expect.objectContaining({ threadId: r.machines.beta!.launches[0]!.threadId, errorCode: null, attemptedAt: new Date(clock).toISOString() }))
  })
})
}

// ===== row-launch-machine-slot.test.ts =====
{
// docketship#5333: a launch that its machine's agent has not answered held the hub's one launch slot, so a Start for another machine waited behind it for up to the launch wait. The slot now
// covers the admission (the cap count and the claim) and not the launch, so an unanswered launch on one machine does not hold back a Start on another, and the cap still counts it.

// A rig starts a hub and two agent sockets; a busy machine can take several seconds for that.

const queued = async (r: Rig): Promise<string[]> => queueKeysOf(await r.raw.getAllRecords(START_QUEUE_SET))
const until = async (ok: () => boolean): Promise<void> => {
  for (let attempt = 0; attempt < 100 && !ok(); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20))
}
/** A rig whose beta agent holds its first launch answer until `release` runs; venus answers at once. */
async function held(maxThreads: number) {
  const r = await rig({ maxThreads, betaThreads: [], venusThreads: [] })
  let release: (answer: Answer) => void = () => undefined
  const first = new Promise<Answer>((resolve) => { release = resolve })
  r.machines.beta!.answer = (command, n) => (n === 1 ? first : { threadId: command.threadId ?? `thr-new-${n}` })
  return { r, release: () => release({ threadId: 't-first' }) }
}

describe('an unanswered launch holds no launch slot against another machine', () => {
  it('launches a Start on venus while a launch on beta is unanswered', async () => {
    const { r, release } = await held(4)
    const onBeta = verb(r, 7, 'start', { environmentId: 'env-beta' })
    await until(() => r.machines.beta!.launches.length === 1)
    expect(r.machines.beta!.launches).toHaveLength(1)
    const onVenus = verb(r, 9, 'start', { environmentId: 'env-venus' })
    try {
      await until(() => r.machines.venus!.launches.length === 1)
      expect(r.machines.venus!.launches).toHaveLength(1)
      expect(await queued(r)).toEqual([])
    } finally {
      release()
      await Promise.all([onBeta, onVenus])
    }
  })

  it('does not launch a second Start on the machine whose launch is unanswered while the row is the same', async () => {
    const { r, release } = await held(4)
    const first = verb(r, 7, 'start', { environmentId: 'env-beta' })
    await until(() => r.machines.beta!.launches.length === 1)
    const again = verb(r, 7, 'start', { environmentId: 'env-venus' })
    try {
      const early = await Promise.race([again.then((a) => a.status), new Promise<string>((resolve) => setTimeout(() => resolve('waiting'), 1500))])
      expect(early).toBe(409)
      expect(r.machines.venus!.launches).toEqual([])
    } finally {
      release()
      await Promise.all([first, again])
    }
  })
})

describe('two Starts still cannot both pass the thread cap', () => {
  it('queues a Start on venus while a launch on beta is unanswered under a cap of 1', async () => {
    const { r, release } = await held(1)
    const onBeta = verb(r, 7, 'start', { environmentId: 'env-beta' })
    await until(() => r.machines.beta!.launches.length === 1)
    try {
      const onVenus = await verb(r, 9, 'start', { environmentId: 'env-venus' })
      expect(onVenus.status, await onVenus.clone().text()).toBe(200)
      expect(r.machines.venus!.launches).toEqual([])
      expect(await queued(r)).toEqual([keyOf(9)])
    } finally {
      release()
      await onBeta
    }
  })

  it('launches one of two Starts pressed together on different machines under a cap of 1, and queues the other', async () => {
    const { r, release } = await held(1)
    const both = Promise.all([verb(r, 7, 'start', { environmentId: 'env-beta' }), verb(r, 9, 'start', { environmentId: 'env-venus' })])
    await until(() => r.machines.beta!.launches.length + r.machines.venus!.launches.length >= 1)
    await new Promise((resolve) => setTimeout(resolve, 300))
    release()
    const answers = await both
    expect(answers.map((a) => a.status)).toEqual([200, 200])
    expect(r.machines.beta!.launches.length + r.machines.venus!.launches.length).toBe(1)
    expect(await queued(r)).toHaveLength(1)
  })
})
}

// ===== row-launch-briefs.test.ts =====
{
// docketship#2273: what the launch verbs put in the `launch` command's brief, and which machine runs it, ported from the bridge route's tests
// (launch-factories-starter-deps.test.ts, launch-spec.test.ts, row-start-names.test.ts). The brief builders are the bridge's own (src/launch/runners.ts); the hub supplies the sources.

// A rig starts a hub and two agent sockets; a busy machine can take several seconds for that.

const label = (name: string) => ({ name, color: 'd93f0b' })
const PARKED = '## Done when\n- [ ] it works\n\n## Parked\n\n- Which retry cap does Login retry use?\n'
const redPr: MirrorPr = { number: 91, title: 'feat: widgets', state: 'open', draft: false, headSha: 'a'.repeat(40), headRef: 'feature/widgets', baseRef: 'develop', updatedAt: '2026-11-04T09:00:00Z', labels: [], checks: 'failure' }
const ghFake = { run: async (args: readonly string[]): Promise<{ stdout: string; stderr: string }> => ({ stdout: args.join(' ').includes('/check-runs') ? JSON.stringify({ check_runs: [] }) : JSON.stringify({ head: { sha: 'prheadsha' } }), stderr: '' }) }
const seeds = [issue(1001, { title: 'Answer row', body: PARKED }), issue(1002, { title: 'Review row', labels: [{ name: 'story' }, { name: 'approved' }, label('needs-review')] }), issue(7)]

describe('a Review on a remote environment (docketship#743 ported)', () => {
  it('a Review with a configured remote environmentId launches on that environment\'s machine and not on the default one', async () => {
    const r = await rig({ issues: seeds, betaThreads: [], venusThreads: [] })
    const res = await post(r, keyOf(1002), 'review', { environmentId: 'env-venus' })
    expect(res.status, await res.clone().text()).toBe(200)
    expect(r.machines.beta?.launches).toEqual([])
    expect(r.machines.venus?.launches).toHaveLength(1)
    expect(r.machines.venus?.launches[0]).toMatchObject({ launch: { subjectKey: keyOf(1002), kind: 'review' } })
  })
})

describe('launch verbs build their own brief (docketship#1404 ported)', () => {
  it('a Fix press on a red PR sends a fix launch on the PR\'s own head branch', async () => {
    const r = await rig({ issues: seeds, prs: [redPr], gh: ghFake, betaThreads: [], venusThreads: [] })
    const res = await post(r, `pr:${REPO}#91`, 'fix')
    expect(res.status, await res.clone().text()).toBe(200)
    const [sent] = r.machines.beta?.launches ?? []
    expect(sent).toMatchObject({ kind: 'launch', launch: { subjectKey: `pr:${REPO}#91`, kind: 'fix' }, worktree: { branch: 'feature/widgets', prepare: { branchPrefix: 'fix' } } })
  })

  it('answer-with-text puts the typed text in the Answer brief, ahead of the answer footer', async () => {
    const r = await rig({ issues: seeds, betaThreads: [], venusThreads: [] })
    const res = await post(r, keyOf(1001), 'answer-with-text', { text: 'ship it' })
    expect(res.status, await res.clone().text()).toBe(200)
    const brief = r.machines.beta?.launches[0]?.brief ?? ''
    expect(brief).toContain('ship it')
    expect(r.machines.beta?.launches[0]?.launch).toMatchObject({ kind: 'answer' })
  })

  it('names each launch op\'s branch prefix in the command (docketship#1520)', async () => {
    const r = await rig({ issues: seeds, prs: [redPr], gh: ghFake, betaThreads: [], venusThreads: [] })
    await post(r, keyOf(1001), 'answer')
    await post(r, keyOf(1002), 'review')
    await post(r, keyOf(7), 'thread-on-this')
    await post(r, `pr:${REPO}#91`, 'fix')
    const prefixes = (r.machines.beta?.launches ?? []).map((l) => [l.launch?.kind, l.worktree?.prepare?.branchPrefix])
    expect(prefixes).toEqual([['answer', 'answer'], ['review', 'review'], ['thread', 'thread'], ['fix', 'fix']])
  })
})

describe('the Start brief (#384, #426, #464 ported)', () => {
  it('starts the thread with the issue text, which names the issue to read', async () => {
    const r = await rig({ betaThreads: [], venusThreads: [] })
    expect((await verb(r, 7, 'start')).status).toBe(200)
    const brief = r.machines.beta?.launches[0]?.brief ?? ''
    expect(brief).toContain(`https://github.com/${REPO}/issues/7`)
    expect(brief).not.toContain('Read its record in docs/goals/')
    expect(brief).not.toContain('{{')
  })

  it('reads the repo\'s start template through the hub\'s template source', async () => {
    const templates = vi.fn(async () => [])
    const r = await rig({ templates, betaThreads: [], venusThreads: [] })
    expect((await verb(r, 7, 'start')).status).toBe(200)
    expect(templates.mock.calls.map((c) => c.slice(0, 2))).toContainEqual(['start', REPO])
  })
})
}
