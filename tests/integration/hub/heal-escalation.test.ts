// docketship#2610 (reqts/self-healing.md, "Escalation"): an invariant that keeps breaking files one defect story, then comments on it. The hub's `gh` is a fake.
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { createMergeRefusalClear } from '../../../packages/hub/src/merge-refusal-clear.ts'
import { createQueueEjected } from '../../../packages/hub/src/queue-ejected.ts'
import { createRowDeadlines } from '../../../packages/hub/src/row-deadlines.ts'
import { deriveRows } from '../../../src/core/derive.ts'
import { healCounts, testOf } from '../../../src/core/heal.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type PrSnapshot, type Row } from '../../../src/core/model.ts'
import { batchRig, greenPr } from '../../helpers/batch-github-rig.js'
import { healRig, STORY_REPO, type HealRig } from '../../helpers/hub-heal-rig.js'
import { BLOCK_TEXT, failedStories, launchHealRig } from '../../helpers/launch-heal-rig.js'
import { iso, MIN, pr, REPO as PR_REPO, T0 as FIXTURE_T0 } from '../../helpers/runtime-fixtures.js'

const H = 3_600_000
const INVARIANT = 'record-not-final'
const repair = async (): Promise<void> => undefined

describe('hub heal: the third repair of one invariant in 24 h files one story', () => {
  it('files exactly one issue with the self-heal and approved labels, then comments on a fourth repair', async () => {
    const r = await healRig({ logLines: () => ['hub settle: settle-on-done for t1 dropped, no longer due', 'hub settle: settle-on-done for t2 dropped, no longer due'] })
    for (const [i, subject] of ['record:hub:a', 'record:hub:b'].entries()) {
      expect(await r.heal.run({ subject, invariant: INVARIANT, cause: `settle-on-done:dropped#${i}` }, repair)).toBe('repaired')
    }
    expect(r.gh.creates()).toHaveLength(0)
    expect(await r.heal.run({ subject: 'record:hub:c', invariant: INVARIANT, cause: 'settle-on-done:dropped#2' }, repair)).toBe('repaired')

    expect(r.gh.creates()).toHaveLength(1)
    const create = r.gh.creates()[0] ?? []
    expect(create.slice(0, 4)).toEqual(['issue', 'create', '--repo', STORY_REPO])
    expect(create.filter((a, i) => create[i - 1] === '--label')).toEqual(['self-heal', 'approved'])
    const [issue] = r.gh.issues
    // #4312: the story files under the self-heal epic with a Related section.
    expect(issue?.parent).toBe(r.gh.epics[0]?.number)
    expect(issue?.body).toMatch(/\n## Related\n/)
    expect(issue?.title).toContain(INVARIANT)
    for (const wanted of ['record:hub:a', 'record:hub:b', 'record:hub:c', 'settle-on-done:dropped#1', 'settle-on-done for t2 dropped', '## Done when', '- test: tests/integration/hub/heal-record-not-final.test.ts']) {
      expect(issue?.body).toContain(wanted)
    }
    // The filing is a record too, so it is capped like a repair.
    expect(await r.heals(`${INVARIANT}:story`)).toMatchObject([{ threadId: `invariant:${INVARIANT}`, key: `https://github.com/${STORY_REPO}/issues/${issue?.number}` }])

    expect(await r.heal.run({ subject: 'record:hub:d', invariant: INVARIANT, cause: 'settle-on-done:dropped#3' }, repair)).toBe('repaired')
    expect(r.gh.creates()).toHaveLength(1)
    expect(issue?.comments).toHaveLength(1)
    expect(issue?.comments[0]).toContain('record:hub:d')
  })

  it('files a story when the same subject repairs twice inside 7 days', async () => {
    const r = await healRig()
    await r.heal.run({ subject: 'record:hub:a', invariant: INVARIANT, cause: 'one' }, repair)
    expect(r.gh.creates()).toHaveLength(0)
    r.clock.now = new Date(r.clock.now.getTime() + 25 * H)
    expect(await r.heal.run({ subject: 'record:hub:a', invariant: INVARIANT, cause: 'two' }, repair)).toBe('repaired')
    expect(r.gh.creates()).toHaveLength(1)
  })

  it('files no second issue inside 24 h when the first story closed, because the filing is capped', async () => {
    const r = await healRig()
    for (const s of ['a', 'b', 'c']) await r.heal.run({ subject: `record:hub:${s}`, invariant: INVARIANT, cause: s }, repair)
    expect(r.gh.creates()).toHaveLength(1)
    for (const i of r.gh.issues) i.state = 'closed'
    await r.heal.run({ subject: 'record:hub:d', invariant: INVARIANT, cause: 'd' }, repair)
    expect(r.gh.creates()).toHaveLength(1)
    r.clock.now = new Date(r.clock.now.getTime() + 25 * H)
    for (const s of ['e', 'f', 'g']) await r.heal.run({ subject: `record:hub:${s}`, invariant: INVARIANT, cause: s }, repair)
    expect(r.gh.creates()).toHaveLength(2)
  })

  // docketship#5355: #5041 filed `superseded` with prediction#1782's daily repairs, and closed when #5054 fixed them. Those repairs stayed inside the 7-day window, so the next single repair
  // of another subject (prediction#2250) met "one subject twice in 7 days" and filed the same story again. A filed story holds the repairs before it.
  it('files no second story for repairs the closed story already held, and files one when a subject repeats after it', async () => {
    const r = await healRig()
    await r.heal.run({ subject: 'record:hub:a', invariant: INVARIANT, cause: 'a1' }, repair)
    r.clock.now = new Date(r.clock.now.getTime() + 25 * H)
    await r.heal.run({ subject: 'record:hub:a', invariant: INVARIANT, cause: 'a2' }, repair)
    expect(r.gh.creates()).toHaveLength(1)
    for (const i of r.gh.issues) i.state = 'closed'

    r.clock.now = new Date(r.clock.now.getTime() + 48 * H)
    expect(await r.heal.run({ subject: 'record:hub:b', invariant: INVARIANT, cause: 'b1' }, repair)).toBe('repaired')
    expect(r.gh.creates()).toHaveLength(1)

    r.clock.now = new Date(r.clock.now.getTime() + 25 * H)
    expect(await r.heal.run({ subject: 'record:hub:b', invariant: INVARIANT, cause: 'b2' }, repair)).toBe('repaired')
    expect(r.gh.creates()).toHaveLength(2)
    const second = r.gh.issues[1]?.body ?? ''
    expect(second).toContain('record:hub:b')
    expect(second).not.toContain('record:hub:a')
    expect(second).toContain(`repaired the invariant \`${INVARIANT}\` 2 times`)
  })

  it('keeps one open story per invariant: another invariant files its own', async () => {
    const r = await healRig()
    for (const s of ['a', 'b', 'c']) await r.heal.run({ subject: `s:${s}`, invariant: INVARIANT, cause: s }, repair)
    for (const s of ['a', 'b', 'c']) await r.heal.run({ subject: `s:${s}`, invariant: 'other-invariant', cause: s }, repair)
    expect(r.gh.issues.map((i) => i.title).sort()).toEqual([expect.stringContaining('other-invariant'), expect.stringContaining(INVARIANT)])
  })

  it('does not file a story for an invariant that opts out, and the repair still counts', async () => {
    const r = await healRig()
    for (const s of ['a', 'b', 'c']) expect(await r.heal.run({ subject: `s:${s}`, invariant: 'issue-stale', cause: s, story: false }, repair)).toBe('repaired')
    expect(r.gh.calls).toEqual([])
    expect(await r.heals('issue-stale')).toHaveLength(3)
  })

  it('a repair for a subject that already had one in 24 h runs nothing and writes nothing', async () => {
    const r = await healRig()
    let ran = 0
    const count = async (): Promise<void> => void (ran += 1)
    expect(await r.heal.run({ subject: 'record:hub:a', invariant: INVARIANT, cause: 'one' }, count)).toBe('repaired')
    expect(await r.heal.run({ subject: 'record:hub:a', invariant: INVARIANT, cause: 'two' }, count)).toBe('capped')
    expect(ran).toBe(1)
    expect(await r.heals(INVARIANT)).toHaveLength(1)
  })

  it('a gh failure while filing leaves the repair done and logs the failure', async () => {
    const r = await healRig()
    r.gh.port.run = async () => {
      throw new Error('gh: rate limited')
    }
    for (const s of ['a', 'b', 'c']) expect(await r.heal.run({ subject: `s:${s}`, invariant: INVARIANT, cause: s }, repair)).toBe('repaired')
    expect(r.warns.some((w) => w.includes('rate limited'))).toBe(true)
  })
})

// docketship#5009 (reqts/self-healing.md, "Escalation and the loop that fixes code"): five repairs add their `heal:<invariant>` record in their own writer and never went through `HubHeal.run`, so a repeat filed no story.
// Each test drives the writer itself (a deadline firing, a lane pass, a launch pass), never `HubHeal.run`, over the real heal rig and the filing fake `gh`.
const storyTitle = (invariant: string): string => `self-heal: ${invariant} keeps breaking`
const storiesOf = (r: HealRig, invariant: string) => r.gh.issues.filter((i) => i.title === storyTitle(invariant))

/** What the filing fake holds for `invariant` once `repairs` repairs ran: no story below three, then exactly one story, then a comment per repair after the third. */
function expectStoryAfter(r: HealRig, invariant: string, repairs: number): void {
  const stories = storiesOf(r, invariant)
  expect(r.gh.creates()).toHaveLength(repairs < 3 ? 0 : 1)
  expect(stories).toHaveLength(repairs < 3 ? 0 : 1)
  if (repairs >= 3) expect(stories[0]?.comments).toHaveLength(repairs - 3)
}

describe('docketship#5009: a repair the writer records itself files one story on the third subject in 24 h, then comments', () => {
  // docketship#107 (owner answer 2026-12-13): a `queue-ejected` repair in another repo files no docketship story; one in docketship's own repo still does.
  async function ejectQueuedPrs(prRepo: string): Promise<HealRig> {
    const r = await healRig()
    const sha = (n: number): string => `${String(n).padStart(2, '0')}`.repeat(20)
    const clock = r.clock
    r.clock.now = new Date(FIXTURE_T0)
    const numbers = [7, 8, 9, 10]
    const queuedAt = new Date(FIXTURE_T0).toISOString()
    const queued = (n: number): AutomationRecord => ({ threadId: `pr:${prRepo}#${n}`, rule: 'merge-queued', key: `${prRepo}#${n}`, value: JSON.stringify({ headSha: sha(n), via: 'lane' }), at: queuedAt, messageId: null, status: 'sent' })
    const prs: PrSnapshot[] = numbers.map((n) => pr({ key: `pr:${prRepo}#${n}`, repo: prRepo, number: n, headSha: sha(n), checks: 'success', createdAt: iso(-2 * 60 * MIN) }))
    const timers: Array<{ fire: () => void; cancelled: boolean }> = []
    const ejected = createQueueEjected({
      deadlines: createRowDeadlines({
        now: () => clock.now.getTime(),
        schedule: (fire) => {
          const timer = { fire, cancelled: false }
          timers.push(timer)
          return () => void (timer.cancelled = true)
        },
      }),
      recordsOf: (subject) => [...numbers.map(queued), ...r.ledger.ledger().automation].filter((x) => x.threadId === subject),
      readPr: async (_repo, number) => ({ state: 'OPEN', headSha: sha(number), inQueue: false, autoMerge: false }),
      record: (rec, commandId) => r.writer.record(commandId, rec),
      afterWrite: () => r.ledger.settle(),
      escalate: (repair) => r.heal.escalate(repair),
      now: () => clock.now.getTime(),
      newId: (() => {
        let n = 0
        return () => `qe-${++n}`
      })(),
      warn: (m) => void r.warns.push(m),
    })
    const rows = deriveRows({ github: { issues: [], prs, envs: [], problem: null }, t3: { threads: [], problem: null }, ledger: { launches: [], adopted: {}, snoozes: [], automation: numbers.map(queued) }, policy: { repos: { [prRepo]: { ...DEFAULT_REPO_POLICY, autoMerge: true, risk: 'low' } } } }, clock.now).rows
    ejected.sync(rows)
    const armed = timers.filter((t) => !t.cancelled)
    expect(armed).toHaveLength(4)
    // Each deadline falls 3 minutes after its `merge-queued` record.
    clock.now = new Date(FIXTURE_T0 + 3 * MIN)
    for (const timer of armed) {
      timer.fire()
      await ejected.settled()
    }
    return r
  }

  it('queue-ejected in docketship\'s own repo', async () => {
    const r = await ejectQueuedPrs(STORY_REPO)
    expect(await r.heals('queue-ejected')).toHaveLength(4)
    expect(r.gh.creates()).toHaveLength(1)
    expect(storiesOf(r, 'queue-ejected')).toHaveLength(1)
    expect(storiesOf(r, 'queue-ejected')[0]?.comments).toHaveLength(1)
    expect(storiesOf(r, 'queue-ejected')[0]?.comments[0]).toContain(`Another repair of \`queue-ejected\`: pr:${STORY_REPO}#`)
  })

  it('queue-ejected in another repo writes its heal records and files no story', async () => {
    const r = await ejectQueuedPrs(PR_REPO)
    expect(await r.heals('queue-ejected')).toHaveLength(4)
    expect(r.gh.creates()).toHaveLength(0)
    expect(storiesOf(r, 'queue-ejected')).toHaveLength(0)
  })

  it('batch-failed', async () => {
    const r = await healRig()
    const lane = await batchRig({ prs: [7, 8, 9, 10, 11, 12].map((n) => greenPr(n)), escalate: (repair) => r.heal.escalate(repair) })
    // Every PR breaks the batch; the base alone passes (docketship#5244: a base that fails alone blames no PR).
    lane.github.checkOf = (tree) => (tree.length > 0 ? 'failure' : 'success')
    const blamed = async (): Promise<string[]> => (await lane.stored()).filter((x) => x.rule === 'heal:batch-failed').map((x) => x.threadId)
    await lane.pass()
    for (let guard = 0; (await blamed()).length < 4 && guard < 40; guard += 1) {
      r.clock.now = new Date(lane.clock.at)
      const before = (await blamed()).length
      await lane.advance(10 * MIN)
      await lane.pass()
      if (lane.candidate() !== 'no candidate ref') await lane.checked(lane.candidate())
      const after = (await blamed()).length
      if (after > before) expectStoryAfter(r, 'batch-failed', after)
    }
    expect(await blamed()).toHaveLength(4)
    expectStoryAfter(r, 'batch-failed', 4)
  })

  it('batch-tree-mismatch, one lane per repo', async () => {
    const r = await healRig()
    for (const [i, repo] of ['acme/one', 'acme/two', 'acme/three', 'acme/four'].entries()) {
      // Each lane rig numbers its record ids from 1, so the repo goes in front to keep the lanes' records apart (the hub's ids are UUIDs).
      const lane = await batchRig({
        repo,
        escalate: async (repair) => {
          r.clock.now = new Date(lane.clock.at)
          await r.heal.escalate({ ...repair, commandId: `${repo}:${repair.commandId}` })
        },
      })
      await lane.pass()
      await lane.advance(10 * MIN)
      lane.github.candidateChecks = 'success'
      lane.github.strayPush = true
      await lane.checked(lane.candidate())
      expect((await lane.stored()).filter((x) => x.rule === 'heal:batch-tree-mismatch').map((x) => x.threadId)).toEqual([`lane:${repo}`])
      expectStoryAfter(r, 'batch-tree-mismatch', i + 1)
    }
  })

  it('superseded', async () => {
    const r = await healRig()
    r.clock.now = new Date('2026-10-09T12:00:00.000Z')
    const stories = failedStories(4, { code: 'internal', closing: true })
    const rig = launchHealRig(r, stories)
    await rig.runner.pass()
    expect(rig.calls.dismissed).toHaveLength(4)
    expect(await r.heals('superseded')).toHaveLength(4)
    expectStoryAfter(r, 'superseded', 4)
  })

  it('cause-cleared', async () => {
    const r = await healRig()
    r.clock.now = new Date('2026-10-09T12:00:00.000Z')
    const stories = failedStories(4, { code: 'config-blocked', text: BLOCK_TEXT, closing: false })
    const rig = launchHealRig(r, { ...stories, providers: ['claudeAgent_example-org'] })
    await rig.runner.pass()
    expect(rig.calls.launch.filter((l) => l.endsWith(' retry'))).toHaveLength(4)
    expect(await r.heals('cause-cleared')).toHaveLength(4)
    expectStoryAfter(r, 'cause-cleared', 4)
  })

  // docketship#5010: one repo setting change clears every held PR of the repo in one read, so the writer's own records reach three subjects at once.
  it('merge-cause-cleared', async () => {
    const r = await healRig()
    const repo = 'acme/app'
    const numbers = [21, 22, 23, 24]
    const shaOf = (n: number): string => `${n}`.repeat(20).slice(0, 40)
    const raw = (n: number): string => `Command failed: gh pr merge ${n} --auto GraphQL: Auto merge is not allowed for this repository (enablePullRequestAutoMerge)`
    const refusalAt = new Date(r.clock.now.getTime() - H).toISOString()
    const refusals: AutomationRecord[] = numbers.map((n) => ({ threadId: `pr:${repo}#${n}`, rule: 'auto-merge', key: shaOf(n), value: raw(n), at: refusalAt, messageId: null, status: 'sent' }) as AutomationRecord)
    const held = numbers.map((n) => ({ key: `pr:${repo}#${n}`, kind: 'pr', repo, state: { kind: 'idle', facts: { kind: 'needs-review', holds: ['merge refused: auto-merge is off for the repo'], refusal: { sha: shaOf(n), tries: 1 } } } }) as unknown as Row)
    const clear = createMergeRefusalClear({
      recordsOf: (subject) => [...refusals, ...r.ledger.ledger().automation].filter((x) => x.threadId === subject),
      readAutoMergeAllowed: async () => true,
      record: (rec, commandId) => r.writer.record(commandId, rec),
      afterWrite: () => r.ledger.settle(),
      escalate: (repair) => r.heal.escalate(repair),
      now: () => r.clock.now.getTime(),
      newId: (() => {
        let n = 0
        return () => `mc-${++n}`
      })(),
      warn: (m) => void r.warns.push(m),
    })
    clear.sync(held)
    await clear.settled()
    expect(await r.heals('merge-cause-cleared')).toHaveLength(4)
    expectStoryAfter(r, 'merge-cause-cleared', 4)
    expect(storiesOf(r, 'merge-cause-cleared')[0]?.comments[0]).toContain(`Another repair of \`merge-cause-cleared\`: pr:${repo}#`)
  })
})

describe('docketship#5009: the story a repair files names a test that exists', () => {
  it.each(['queue-ejected', 'batch-failed', 'batch-tree-mismatch', 'superseded', 'cause-cleared', 'merge-cause-cleared'])('%s', (invariant) => {
    expect(existsSync(fileURLToPath(new URL(`../../../${testOf(invariant)}`, import.meta.url)))).toBe(true)
  })
})

// docketship#172: a closed self-heal story holds no record of whether its fix stopped the repair. When the story closes with a merged PR, a repair of the invariant within 7 days of the merge
// comments on the closed story, and 7 days with no repair comment once that the repair stopped. The merge reads through the fake `gh`; the 7-day deadline is a recorded timer the test fires.
const DAY = 24 * H
const MERGED_PR = 77

/** Files the story with three repairs, closes it, and lets the hub see the close with PR #77 merged at the rig's clock. */
async function closeStoryWithMergedPr(r: HealRig, mergedPr: Partial<{ state: 'OPEN' | 'MERGED' | 'CLOSED'; mergedAt: string | null }> = {}) {
  for (const s of ['a', 'b', 'c']) await r.heal.run({ subject: `record:hub:${s}`, invariant: INVARIANT, cause: s }, repair)
  const story = storiesOf(r, INVARIANT)[0]
  if (story === undefined) throw new Error('no story was filed')
  story.state = 'closed'
  story.closedBy = [MERGED_PR]
  r.gh.prs.set(MERGED_PR, { state: 'MERGED', mergedAt: r.clock.now.toISOString(), ...mergedPr })
  await r.closedStory.onStoryClosed({ repo: STORY_REPO, number: story.number })
  return story
}

describe('docketship#172: a repair after a self-heal story closed with a merged PR comments on the closed story', () => {
  it('comments within 7 days of the merge, naming the repair subject, its time and the merged PR', async () => {
    const r = await healRig({ closedStory: true })
    const story = await closeStoryWithMergedPr(r)
    const mergedAt = r.clock.now.toISOString()
    expect(story.comments).toEqual([])

    r.clock.now = new Date(r.clock.now.getTime() + 2 * DAY)
    expect(await r.heal.run({ subject: 'record:hub:z', invariant: INVARIANT, cause: 'z' }, repair)).toBe('repaired')

    expect(story.state).toBe('closed')
    expect(r.gh.creates()).toHaveLength(1)
    expect(story.comments).toHaveLength(1)
    for (const wanted of ['record:hub:z', r.clock.now.toISOString(), `${STORY_REPO}#${MERGED_PR}`, mergedAt, INVARIANT]) expect(story.comments[0]).toContain(wanted)
  })

  it('comments on every repair inside the window and never at 7 days or later', async () => {
    const r = await healRig({ closedStory: true })
    const story = await closeStoryWithMergedPr(r)
    r.clock.now = new Date(r.clock.now.getTime() + 1 * DAY)
    await r.heal.run({ subject: 'record:hub:y', invariant: INVARIANT, cause: 'y' }, repair)
    r.clock.now = new Date(r.clock.now.getTime() + 2 * DAY)
    await r.heal.run({ subject: 'record:hub:x', invariant: INVARIANT, cause: 'x' }, repair)
    expect(story.comments).toHaveLength(2)
    r.clock.now = new Date(r.clock.now.getTime() + 5 * DAY)
    await r.heal.run({ subject: 'record:hub:w', invariant: INVARIANT, cause: 'w' }, repair)
    expect(story.comments).toHaveLength(2)
  })

  it('comments once that the repair stopped when 7 days pass with no repair, naming the merged PR and the 7-day window', async () => {
    const r = await healRig({ closedStory: true })
    const story = await closeStoryWithMergedPr(r)
    const live = r.timers.filter((t) => !t.cancelled)
    expect(live).toHaveLength(1)
    expect(live[0]?.delayMs).toBe(7 * DAY)

    r.clock.now = new Date(r.clock.now.getTime() + 7 * DAY)
    live[0]?.fire()
    await r.closedStory.settled()
    expect(story.comments).toHaveLength(1)
    for (const wanted of [`${STORY_REPO}#${MERGED_PR}`, '7 days', INVARIANT]) expect(story.comments[0]).toContain(wanted)

    // The hub sees the same close twice (the webhook and its own close), and a restart reads the markers again: no second comment.
    await r.closedStory.onStoryClosed({ repo: STORY_REPO, number: story.number })
    live[0]?.fire()
    await r.closedStory.settled()
    r.closedStory.start()
    expect(r.timers.filter((t) => !t.cancelled)).toHaveLength(1)
    expect(story.comments).toHaveLength(1)
  })

  it('comments no stop when a repair came inside the 7 days', async () => {
    const r = await healRig({ closedStory: true })
    const story = await closeStoryWithMergedPr(r)
    r.clock.now = new Date(r.clock.now.getTime() + 3 * DAY)
    await r.heal.run({ subject: 'record:hub:z', invariant: INVARIANT, cause: 'z' }, repair)
    expect(story.comments).toHaveLength(1)
    r.clock.now = new Date(r.clock.now.getTime() + 4 * DAY)
    r.timers.filter((t) => !t.cancelled).forEach((t) => t.fire())
    await r.closedStory.settled()
    expect(story.comments).toHaveLength(1)
    expect(story.comments[0]).not.toContain('stopped')
  })

  it('re-arms the 7-day deadline from the ledger after a restart', async () => {
    const r = await healRig({ closedStory: true })
    const story = await closeStoryWithMergedPr(r)
    r.timers.forEach((t) => void (t.cancelled = true))
    r.clock.now = new Date(r.clock.now.getTime() + 1 * DAY)
    r.closedStory.start()
    const live = r.timers.filter((t) => !t.cancelled)
    expect(live).toHaveLength(1)
    expect(live[0]?.delayMs).toBe(6 * DAY)
    r.clock.now = new Date(r.clock.now.getTime() + 6 * DAY)
    live[0]?.fire()
    await r.closedStory.settled()
    expect(story.comments).toHaveLength(1)
    expect(story.comments[0]).toContain('7 days')
  })

  it('adds no comment of this kind while the story is open: the existing comment on the open story stays the only one', async () => {
    const r = await healRig({ closedStory: true })
    for (const s of ['a', 'b', 'c']) await r.heal.run({ subject: `record:hub:${s}`, invariant: INVARIANT, cause: s }, repair)
    await r.heal.run({ subject: 'record:hub:d', invariant: INVARIANT, cause: 'd' }, repair)
    const [story] = storiesOf(r, INVARIANT)
    expect(story?.state).toBe('open')
    expect(story?.comments).toHaveLength(1)
    expect(story?.comments[0]).toContain('Another repair of')
    expect(r.timers).toHaveLength(0)
  })

  it('leaves a story closed with no merged PR alone', async () => {
    const r = await healRig({ closedStory: true })
    await closeStoryWithMergedPr(r, { state: 'CLOSED', mergedAt: null })
    expect(r.timers).toHaveLength(0)
    r.clock.now = new Date(r.clock.now.getTime() + 1 * DAY)
    await r.heal.run({ subject: 'record:hub:z', invariant: INVARIANT, cause: 'z' }, repair)
    expect(storiesOf(r, INVARIANT)[0]?.comments).toEqual([])
  })

  it('counts the marker and quiet records as neither a repair nor a story filing', async () => {
    const r = await healRig({ closedStory: true })
    await closeStoryWithMergedPr(r)
    const closedAt = r.clock.now
    r.clock.now = new Date(closedAt.getTime() + 7 * DAY)
    r.timers.filter((t) => !t.cancelled).forEach((t) => t.fire())
    await r.closedStory.settled()
    const rules = r.heal.all().map((x) => x.rule)
    expect(rules).toContain(`heal:${INVARIANT}:closed`)
    expect(rules).toContain(`heal:${INVARIANT}:quiet`)
    // Read with the clock at the close, where the three repairs are inside the counting window.
    const counts = healCounts(r.heal.all(), closedAt)
    expect(counts[INVARIANT]).toBe(3)
    expect(Object.keys(counts).filter((k) => k.endsWith(':closed') || k.endsWith(':quiet'))).toEqual([])
    expect(r.heal.entries().filter((e) => e.invariant.endsWith(':closed') || e.invariant.endsWith(':quiet'))).toEqual([])
  })
})

// docketship#179: a self-heal story that closed before the hub could run `onStoryClosed` for it (the hub was down, or the follow-up above had not shipped) has a `heal:<invariant>:story` record and no
// `:closed` record. `start` reads each invariant's newest story record, asks GitHub whether that story closed with a merged PR, and writes the missing closed record.
describe('docketship#179: at start, a closed self-heal story with no closed-story record gets one', () => {
  /** Files the story with three repairs, then closes it on GitHub with PR #77 merged at the rig's clock, with no `onStoryClosed` call: the hub never saw the close. */
  async function closedUnseen(r: HealRig, mergedPr: Partial<{ state: 'OPEN' | 'MERGED' | 'CLOSED'; mergedAt: string | null }> = {}) {
    for (const s of ['a', 'b', 'c']) await r.heal.run({ subject: `record:hub:${s}`, invariant: INVARIANT, cause: s }, repair)
    const story = storiesOf(r, INVARIANT)[0]
    if (story === undefined) throw new Error('no story was filed')
    story.state = 'closed'
    story.closedBy = [MERGED_PR]
    r.gh.prs.set(MERGED_PR, { state: 'MERGED', mergedAt: r.clock.now.toISOString(), ...mergedPr })
    return story
  }
  const closedRecords = (r: HealRig) => r.heal.all().filter((x) => x.rule === `heal:${INVARIANT}:closed`)

  it('writes the closed record from the merged PR and its merge time, and arms the 7-day deadline', async () => {
    const r = await healRig()
    const story = await closedUnseen(r)
    const mergedAt = r.clock.now.toISOString()
    r.clock.now = new Date(r.clock.now.getTime() + 1 * DAY)

    r.closedStory.start()
    await r.closedStory.settled()

    const [record] = closedRecords(r)
    expect(closedRecords(r)).toHaveLength(1)
    expect(record).toMatchObject({ threadId: `story:${STORY_REPO}#${story.number}`, key: `${STORY_REPO}#${MERGED_PR}`, value: mergedAt })
    const live = r.timers.filter((t) => !t.cancelled)
    expect(live).toHaveLength(1)
    expect(live[0]?.delayMs).toBe(6 * DAY)
    expect(story.comments).toEqual([])
  })

  it('comments on a repair inside 7 days of the merge, naming the repair subject, its time and the merged PR', async () => {
    const r = await healRig()
    const story = await closedUnseen(r)
    const mergedAt = r.clock.now.toISOString()
    r.closedStory.start()
    await r.closedStory.settled()

    r.clock.now = new Date(r.clock.now.getTime() + 2 * DAY)
    expect(await r.heal.run({ subject: 'record:hub:z', invariant: INVARIANT, cause: 'z' }, repair)).toBe('repaired')

    expect(r.gh.creates()).toHaveLength(1)
    expect(story.comments).toHaveLength(1)
    for (const wanted of ['record:hub:z', r.clock.now.toISOString(), `${STORY_REPO}#${MERGED_PR}`, mergedAt, INVARIANT]) expect(story.comments[0]).toContain(wanted)
  })

  it('writes no second record and no comment for a story that has a closed record, is still open, or closed with no merged PR; a second start adds nothing', async () => {
    const seen = await healRig()
    const seenStory = await closedUnseen(seen)
    await seen.closedStory.onStoryClosed({ repo: STORY_REPO, number: seenStory.number })
    seen.closedStory.start()
    await seen.closedStory.settled()
    expect(closedRecords(seen)).toHaveLength(1)
    expect(seenStory.comments).toEqual([])

    const open = await healRig()
    for (const s of ['a', 'b', 'c']) await open.heal.run({ subject: `record:hub:${s}`, invariant: INVARIANT, cause: s }, repair)
    open.closedStory.start()
    await open.closedStory.settled()
    expect(closedRecords(open)).toHaveLength(0)
    expect(open.timers).toHaveLength(0)

    const unmerged = await healRig()
    const unmergedStory = await closedUnseen(unmerged, { state: 'CLOSED', mergedAt: null })
    unmerged.closedStory.start()
    await unmerged.closedStory.settled()
    expect(closedRecords(unmerged)).toHaveLength(0)
    expect(unmerged.timers).toHaveLength(0)
    unmerged.clock.now = new Date(unmerged.clock.now.getTime() + 1 * DAY)
    await unmerged.heal.run({ subject: 'record:hub:z', invariant: INVARIANT, cause: 'z' }, repair)
    expect(unmergedStory.comments).toEqual([])

    const twice = await healRig()
    await closedUnseen(twice)
    twice.closedStory.start()
    await twice.closedStory.settled()
    twice.closedStory.start()
    await twice.closedStory.settled()
    expect(closedRecords(twice)).toHaveLength(1)
  })

  it('reads only the newest story of an invariant: an older closed story that a newer one replaced gets no record', async () => {
    const r = await healRig()
    const older = await closedUnseen(r)
    r.clock.now = new Date(r.clock.now.getTime() + 2 * DAY)
    // The older story is closed and merged; a repeat files a newer story, which is open.
    for (const s of ['d', 'e', 'f']) await r.heal.run({ subject: `record:hub:${s}`, invariant: INVARIANT, cause: s }, repair)
    expect(storiesOf(r, INVARIANT)).toHaveLength(2)
    r.closedStory.start()
    await r.closedStory.settled()
    expect(closedRecords(r)).toHaveLength(0)
    expect(older.comments).toEqual([])
  })
})
