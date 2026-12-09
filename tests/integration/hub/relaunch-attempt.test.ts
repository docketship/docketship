// docketship#4212, reqts/parallel-attempts.md: `POST /api/rows/{story}:relaunch-attempt` starts a new thread for one attempt of a group whose thread ended on a quota error. The new thread runs under the same
// attempt subject, branch, group and model, and counts one launch against the story budget. A real hub with fake agents over the WebSocket agent link. No test spawns `gh` or reaches T3.
import { afterEach, describe, expect, it } from 'vitest'
import { createStoryBudget } from '../../../src/budget/story-budget.js'
import { auth, iso, keyOf, rig, stopRigs, threadOf, verb, type Rig, type Sent } from '../../helpers/hub-rig.js'

afterEach(stopRigs)

const REPO = 'acme/app'
const STORY = keyOf(7)
const SUBJECT = (index: number): string => `attempt:${REPO}#7/a${index}`
const MODELS = [
  { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' },
  { instanceId: 'claudeAgent', model: 'claude-opus-5-5' },
]
const QUOTA = 'Claude API rate limit reached. Try again later.'

interface LaunchRow { threadId: string; subjectKey: string; createdAt: string; errorCode: string | null; args?: { attempt?: { group: string; branch: string; model: string; instanceId?: string; index: number; count: number; story: string } } }
const launchRows = async (r: Rig): Promise<LaunchRow[]> => (Object.values(await r.ledger.getAllRecords('launch')) as LaunchRow[]).sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))
const sentLaunches = (r: Rig): Sent[] => Object.values(r.machines).flatMap((m) => m.launches)
const budgetOf = (r: Rig) => createStoryBudget({ limits: () => ({ launches: 8, turns: 50, hours: 72 }), store: r.raw, now: () => new Date('2026-11-06T12:00:00.000Z'), park: async () => undefined, holder: 'test', warn: () => undefined })

async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean): Promise<T> {
  let value = await read()
  for (let attempt = 0; attempt < 150 && !done(value); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    value = await read()
  }
  return value
}

const rowOf = async (r: Rig, key: string) => (await (await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(key)}`, { headers: auth })).json()) as {
  attempts?: Array<{ index: number; subject: string; threadId: string; branch: string; model: string; work: { kind: string } }>
}

/** A group of two attempts, both launched; then the agent reports attempt `ended` out of quota and the other running. */
async function groupWithEndedAttempt(r: Rig, ended = 2, models: ReadonlyArray<{ instanceId: string; model: string }> = MODELS): Promise<{ ids: string[] }> {
  expect((await verb(r, 7, 'start-attempts', { models })).status).toBe(202)
  await until(() => sentLaunches(r), (l) => l.length >= 2)
  const ids = (await launchRows(r)).map((l) => l.threadId)
  expect(ids).toHaveLength(2)
  const failedRun = { status: 'failed' as const, ordinal: 1, requestedAt: iso('2026-11-06T11:58:30Z'), runId: null, error: QUOTA }
  r.machines.beta!.push(ids.map((threadId, i) => threadOf(7, 'p-beta', { threadId, title: `Work story 7 (attempt ${i + 1} of 2)`, branch: `story/7-x-a${i + 1}`, ...(i + 1 === ended ? { runs: [failedRun], messages: [] } : {}) })))
  await until(() => rowOf(r, STORY), (row) => row.attempts?.[ended - 1]?.work.kind === 'ended')
  return { ids }
}

describe('docketship#4212: relaunch-attempt', () => {
  it('starts a new thread under the same attempt subject, branch, group and model, and counts one launch against the story', async () => {
    const r = await rig()
    const { ids } = await groupWithEndedAttempt(r)
    const endedRecord = (await launchRows(r)).find((l) => l.subjectKey === SUBJECT(2))
    const spentBefore = (await budgetOf(r).spend(STORY)).launches
    expect(spentBefore).toBe(2)

    // The quota rule's press: automatic, so no new budget window opens and the launch counts in the one the group spent from.
    const res = await verb(r, 7, 'relaunch-attempt', { index: 2, autostart: true })
    const body = (await res.json()) as Awaited<ReturnType<typeof rowOf>>
    expect(res.status, JSON.stringify(body)).toBe(200)

    const sent = await until(() => sentLaunches(r), (l) => l.length >= 3)
    expect(sent).toHaveLength(3)
    const [first, again] = sent.filter((l) => l.launch?.subjectKey === SUBJECT(2))
    expect(again?.launch?.subjectKey).toBe(SUBJECT(2))
    expect(again?.worktree?.branch).toBe(first?.worktree?.branch)
    expect(again?.modelSelection).toMatchObject({ model: 'claude-opus-5-5' })
    expect(again?.threadId).not.toBe(ids[1])
    expect(again?.brief).toContain('attempt 2 of 2')

    // The launch set holds one record per subject, so the relaunch's record replaces the ended attempt's: same group, index, count, branch and model.
    const rows = await until(() => launchRows(r), (l) => l.find((x) => x.subjectKey === SUBJECT(2))?.threadId === again?.threadId)
    expect(rows.map((l) => l.subjectKey)).toEqual([SUBJECT(1), SUBJECT(2)])
    const relaunchRecord = rows.find((l) => l.subjectKey === SUBJECT(2))
    expect(relaunchRecord?.threadId).toBe(again?.threadId)
    expect(relaunchRecord?.errorCode).toBeNull()
    expect(relaunchRecord?.args?.attempt).toEqual(endedRecord?.args?.attempt)

    expect((await budgetOf(r).spend(STORY)).launches).toBe(spentBefore + 1)

    // The group keeps its two attempts: the new thread stands in the second.
    const row = await until(() => rowOf(r, STORY), (v) => v.attempts?.[1]?.threadId === relaunchRecord?.threadId)
    expect(row.attempts?.map((a) => [a.index, a.subject])).toEqual([[1, SUBJECT(1)], [2, SUBJECT(2)]])
    expect(row.attempts?.[1]?.threadId).toBe(relaunchRecord?.threadId)
  })

  // docketship#4673: the launch record names the instance the attempt ran on, so a relaunch is not a guess among the instances that list the model.
  const ON_ACCOUNT = [{ instanceId: 'claudeAgent_example-org', model: 'claude-sonnet-5-5' }, { instanceId: 'claudeAgent_example-org', model: 'claude-sonnet-5-5' }]

  it('records the instance an attempt launched on in args.attempt', async () => {
    const r = await rig()
    await groupWithEndedAttempt(r, 2, ON_ACCOUNT)

    const rows = await launchRows(r)

    expect(rows.map((l) => l.args?.attempt?.instanceId)).toEqual(['claudeAgent_example-org', 'claudeAgent_example-org'])
  })

  it('relaunches an attempt on the instance it ran on when that instance has room, though an earlier instance lists the model too', async () => {
    const r = await rig()
    await groupWithEndedAttempt(r, 2, ON_ACCOUNT)

    expect((await verb(r, 7, 'relaunch-attempt', { index: 2 })).status).toBe(200)

    const sent = await until(() => sentLaunches(r), (l) => l.length >= 3)
    const again = sent.filter((l) => l.launch?.subjectKey === SUBJECT(2))[1]
    expect(again?.modelSelection).toMatchObject({ instanceId: 'claudeAgent_example-org', model: 'claude-sonnet-5-5' })
    const rows = await until(() => launchRows(r), (l) => l.find((x) => x.subjectKey === SUBJECT(2))?.threadId === again?.threadId)
    expect(rows.find((l) => l.subjectKey === SUBJECT(2))?.args?.attempt?.instanceId).toBe('claudeAgent_example-org')
  })

  it('refuses a second relaunch of the same attempt once its new thread stands in the group', async () => {
    const r = await rig()
    await groupWithEndedAttempt(r)
    expect((await verb(r, 7, 'relaunch-attempt', { index: 2, autostart: true })).status).toBe(200)
    await until(() => sentLaunches(r), (l) => l.length >= 3)
    await until(() => rowOf(r, STORY), (v) => v.attempts?.[1]?.work.kind === 'starting' || v.attempts?.[1]?.work.kind === 'working')

    const res = await verb(r, 7, 'relaunch-attempt', { index: 2, autostart: true })

    expect(res.status).toBe(409)
    expect(sentLaunches(r)).toHaveLength(3)
    expect((await budgetOf(r).spend(STORY)).launches).toBe(3)
  })

  it('answers 409 for an attempt that has not ended on a quota error, and launches nothing', async () => {
    const r = await rig()
    await groupWithEndedAttempt(r)

    const res = await verb(r, 7, 'relaunch-attempt', { index: 1 })

    expect(res.status).toBe(409)
    expect(((await res.json()) as { message: string }).message).toContain('attempt 1')
    expect(sentLaunches(r)).toHaveLength(2)
    expect((await budgetOf(r).spend(STORY)).launches).toBe(2)
  })

  it('answers 409 for an attempt index the group lacks, and for a story with no group', async () => {
    const r = await rig()
    await groupWithEndedAttempt(r)

    expect((await verb(r, 7, 'relaunch-attempt', { index: 3 })).status).toBe(409)
    expect((await verb(r, 9, 'relaunch-attempt', { index: 1 })).status).toBe(409)
    expect(sentLaunches(r)).toHaveLength(2)
  })

  it('answers 400 for a body with no attempt index', async () => {
    const r = await rig()
    await groupWithEndedAttempt(r)

    expect((await verb(r, 7, 'relaunch-attempt', {})).status).toBe(400)
    expect((await verb(r, 7, 'relaunch-attempt', { index: 5 })).status).toBe(400)
  })

  it('answers 409 and launches nothing when the story budget has no launch left, as an autostart relaunch is parked', async () => {
    const r = await rig()
    await groupWithEndedAttempt(r)
    for (let i = 0; i < 6; i += 1) await budgetOf(r).recordLaunch(STORY, `earlier-${i}`)

    const res = await verb(r, 7, 'relaunch-attempt', { index: 2, autostart: true })

    expect(res.status).toBe(409)
    expect(sentLaunches(r)).toHaveLength(2)
  })

  // docketship#4672: the quota rule writes its spent record before this verb runs, so a refusal that started nothing says so and the rule takes the record back.
  it('answers 409 marked as launching nothing when no thread slot is free, and counts no launch', async () => {
    const r = await rig({ maxThreads: 3 })
    const { ids } = await groupWithEndedAttempt(r)
    const failedRun = { status: 'failed' as const, ordinal: 1, requestedAt: iso('2026-11-06T11:58:30Z'), runId: null, error: QUOTA }
    r.machines.beta!.push([
      threadOf(7, 'p-beta', { threadId: ids[0]!, title: 'Work story 7 (attempt 1 of 2)', branch: 'story/7-x-a1' }),
      threadOf(7, 'p-beta', { threadId: ids[1]!, title: 'Work story 7 (attempt 2 of 2)', branch: 'story/7-x-a2', runs: [failedRun], messages: [] }),
      threadOf(8, 'p-beta'),
      threadOf(9, 'p-beta'),
    ])
    await until(() => rowOf(r, STORY), (row) => row.attempts?.[1]?.work.kind === 'ended')

    const res = await verb(r, 7, 'relaunch-attempt', { index: 2, autostart: true })
    const body = (await res.json()) as { message: string; data?: { launched?: boolean } }

    expect(res.status, JSON.stringify(body)).toBe(409)
    expect(body.message).toContain('no thread slot is free')
    expect(body.data?.launched).toBe(false)
    expect(sentLaunches(r)).toHaveLength(2)
    expect((await budgetOf(r).spend(STORY)).launches).toBe(2)
  })

  it('answers 409 without the nothing-launched mark when the budget has no launch left', async () => {
    const r = await rig()
    await groupWithEndedAttempt(r)
    for (let i = 0; i < 6; i += 1) await budgetOf(r).recordLaunch(STORY, `earlier-${i}`)

    const body = (await (await verb(r, 7, 'relaunch-attempt', { index: 2, autostart: true })).json()) as { data?: { launched?: boolean } }

    expect(body.data?.launched).toBeUndefined()
  })

  it('answers 403 and sends nothing when the hub is read-only', async () => {
    const r = await rig({ allowCommands: false })

    expect((await verb(r, 7, 'relaunch-attempt', { index: 2 })).status).toBe(403)
    expect(sentLaunches(r)).toEqual([])
  })
})
