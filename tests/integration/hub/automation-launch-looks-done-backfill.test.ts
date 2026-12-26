// docketship#175 (epic #165): an open story that a merge met before the merge pass (#167) shipped gets one dry run at the head of the default branch, and a "looks done" question when its run items pass.
// The launch runner is real; the agent check and the park are injected, so no test spawns `gh` or reaches an agent.
import { describe, expect, it } from 'vitest'
import { createLaunchRunner } from '../../../packages/hub/src/automation-launch.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type IssueFacts } from '../../../src/core/model.js'
import { looksDoneBackfillKey, looksDoneKey } from '../../../src/core/looks-done.js'
import type { ParkQuestion } from '../../../src/core/park-question.js'
import { createEffectClaims } from '../../../src/state/effect-claims.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { withRowFeed } from '../../helpers/hub-row-feed.js'
import { envSnapshot, issueFacts } from '../../helpers/row-feed.js'

const NOW = new Date('2026-12-13T12:00:00.000Z')
const REPO = 'acme/widgets'
const HEAD = 'd'.repeat(40)
const HEAD_TIME = '2026-12-13T11:00:00Z'
const MOVED = 'e'.repeat(40)
const storyKey = (n: number): string => `story:${REPO}#${n}`
const PASSING = { passing: ['cmd: `./check.sh` exits 0'], failing: [], notRun: [], ownerOpen: [] }
const NEW_STORY_BODY = '## Done when\n\n- `test:` (`tests/unit/v2-needs-page.test.tsx`) a card with a recommendation renders it in a `data-rec-box` element\n'
const FAILING = { passing: [], failing: ['cmd: `./check.sh` exits 0'], notRun: [], ownerOpen: [] }

interface RigInput {
  issues: IssueFacts[]
  automation?: AutomationRecord[]
  /** Stories whose dry run fails; every other run passes. */
  failing?: number[]
  /** The `develop` head the env snapshot holds; `null`: the repo has no `develop` env. */
  head?: string | null
  /** The machine of the repo's checkout; `null`: no machine holds it. */
  machine?: string | null
}

function rig(input: RigInput & { autoClose?: boolean }) {
  const automation: AutomationRecord[] = [...(input.automation ?? [])]
  const runs: Array<{ story: number; sha: string; backfill: boolean | undefined }> = []
  const parked: Array<{ story: string; question: ParkQuestion }> = []
  const closed: Array<{ story: string; comment: string }> = []
  const retracted: string[] = []
  let head = input.head === undefined ? HEAD : input.head
  let ids = 0
  const effects = createEffectClaims({ store: createMemoryStateStore(), holder: 'hub', warn: () => undefined, now: () => NOW })
  const runner = createLaunchRunner({
    sources: withRowFeed({
      github: () => ({ issues: input.issues, prs: [], envs: head === null ? [] : [envSnapshot(REPO, 'develop', { sha: head, checks: 'success' })], problem: null }),
      threads: () => [],
      ledger: () => ({ launches: [], snoozes: [], automation: [...automation], adopted: {} }),
      policy: () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY } } }) as never,
      startQueue: () => [],
      autostartRepos: () => null,
      disabledRepos: () => [],
      threadLimitPrefs: () => ({}),
      autostartLaunches: () => [],
      settle: async () => undefined,
    }, () => NOW),
    holds: async () => true,
    launch: async () => ({ queued: false }),
    admits: async () => undefined,
    startNow: async () => undefined,
    effects,
    machine: 'beta',
    maxThreads: 4,
    now: () => NOW,
    automation: { record: async (_id, record) => void automation.push(record), mark: async () => undefined },
    newId: () => `id-${(ids += 1)}`,
    parkStory: async (story, question) => void parked.push({ story, question }),
    ...(input.autoClose === true ? { closeLooksDone: async (story, comment) => void closed.push({ story, comment }) } : {}),
    retractLooksDone: async (story) => void retracted.push(story),
    postMergeGh: { noteOnce: async () => undefined, comment: async () => undefined, closingStories: async () => [], body: async () => '', commitTime: async () => HEAD_TIME },
    checks: {
      machineOf: () => (input.machine === null ? undefined : 'beta'),
      statuses: async () => [],
      // The real check writes the story's `null` start record before it sends; a report follows.
      run: async (check) => {
        runs.push({ story: check.story ?? 0, sha: check.sha, backfill: check.backfill })
        automation.push({ threadId: check.subject, rule: 'looks-done', key: check.backfill === true ? looksDoneBackfillKey(check.sha) : looksDoneKey(check.pr, check.sha), value: null, at: NOW.toISOString(), messageId: null, status: 'sent' })
        const failing = input.failing?.includes(check.story ?? 0) === true
        return { passed: !failing, code: failing ? 1 : 0, sha: check.sha, description: 'dry run', comment: null, closingIssueNumbers: [], looksDone: failing ? FAILING : PASSING }
      },
    },
    warn: () => undefined,
  })
  /** One pass, then waits for the background dry runs it started. */
  const pass = async (): Promise<void> => {
    await runner.pass()
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return { pass, runs, parked, closed, retracted, automation, moveHead: (sha: string) => void (head = sha) }
}

const open = (n: number, over: Partial<IssueFacts> = {}): IssueFacts => issueFacts(REPO, n, { hasDoneWhen: true, createdAt: '2026-12-01T00:00:00Z', ...over })

describe('looks-done backfill: the hub dry-runs the open stories a merge met before #167 (docketship#175)', () => {
  it('dry-runs each open story with a Done-when and no looks-done record at the head of develop, and parks the question on the ones whose run items pass', async () => {
    const r = rig({ issues: [open(11), open(12), open(13)], failing: [12] })
    await r.pass()
    expect(r.runs).toEqual([
      { story: 11, sha: HEAD, backfill: true },
      { story: 12, sha: HEAD, backfill: true },
      { story: 13, sha: HEAD, backfill: true },
    ])
    expect(r.parked.map((p) => p.story)).toEqual([storyKey(11), storyKey(13)])
    expect(r.parked[0]?.question.text).toContain('Story #11 looks done at the head of the default branch: close it?')
    expect(r.parked[0]?.question.text).toContain(HEAD)
    expect(r.automation.filter((a) => a.rule === 'looks-done' && a.value !== null).map((a) => [a.threadId, a.key, a.value])).toEqual([
      [storyKey(11), looksDoneBackfillKey(HEAD), 'card'],
      [storyKey(12), looksDoneBackfillKey(HEAD), 'none'],
      [storyKey(13), looksDoneBackfillKey(HEAD), 'card'],
    ])
  })

  it('sends at most 5 dry runs for one hub pass, and the next pass sends the rest', async () => {
    const r = rig({ issues: [11, 12, 13, 14, 15, 16, 17].map((n) => open(n)) })
    await r.pass()
    expect(r.runs.map((run) => run.story)).toEqual([11, 12, 13, 14, 15])
    await r.pass()
    expect(r.runs.map((run) => run.story)).toEqual([11, 12, 13, 14, 15, 16, 17])
  })

  it('sends no dry run on a second backfill at the same head sha, and none at a later head for a story it already ran', async () => {
    const r = rig({ issues: [open(11), open(12)] })
    await r.pass()
    expect(r.runs).toHaveLength(2)
    await r.pass()
    await r.pass()
    expect(r.runs).toHaveLength(2)
    r.moveHead(MOVED)
    await r.pass()
    expect(r.runs).toHaveLength(2)
    expect(r.parked).toHaveLength(2)
  })

  it('sends no dry run for a story with an open PR, a story with a looks-done record, a closed story or a story with no Done-when', async () => {
    const merged: AutomationRecord = { threadId: storyKey(13), rule: 'looks-done', key: looksDoneKey(40, MOVED), value: 'none', at: '2026-12-13T11:00:00Z', messageId: null, status: 'sent' }
    const r = rig({
      issues: [
        open(11, { closingPrs: [{ repo: REPO, number: 41, url: `https://github.com/${REPO}/pull/41` }] }),
        open(12, { state: 'closed' }),
        open(13),
        open(14, { hasDoneWhen: false }),
        open(15),
      ],
      automation: [merged],
    })
    await r.pass()
    expect(r.runs.map((run) => run.story)).toEqual([15])
  })

  it('sends no dry run while the repo has no develop head or no machine holds its checkout', async () => {
    const noHead = rig({ issues: [open(11)], head: null })
    await noHead.pass()
    expect(noHead.runs).toEqual([])
    const noMachine = rig({ issues: [open(11)], machine: null })
    await noMachine.pass()
    expect(noMachine.runs).toEqual([])
  })

  it('sends no dry run and parks no question for a story filed after the head commit, though its test: item names an existing test file; a story filed before it still gets its question (docketship#183)', async () => {
    const r = rig({ issues: [open(183, { createdAt: '2026-12-13T11:30:00Z', body: NEW_STORY_BODY } as Partial<IssueFacts>), open(11)] })
    await r.pass()
    expect(r.runs.map((run) => run.story)).toEqual([11])
    expect(r.parked.map((p) => p.story)).toEqual([storyKey(11)])
  })

  it('auto-closes stories whose Done-when items all ran and passed when closeLooksDone is wired, and parks nothing', async () => {
    const r = rig({ issues: [open(11), open(12), open(13)], failing: [12], autoClose: true })
    await r.pass()
    expect(r.closed.map((c) => c.story)).toEqual([storyKey(11), storyKey(13)])
    expect(r.closed[0]?.comment).toContain(HEAD)
    expect(r.parked).toEqual([])
    expect(r.automation.filter((a) => a.rule === 'looks-done' && a.value !== null).map((a) => [a.threadId, a.key, a.value])).toEqual([
      [storyKey(11), looksDoneBackfillKey(HEAD), 'closed'],
      [storyKey(12), looksDoneBackfillKey(HEAD), 'none'],
      [storyKey(13), looksDoneBackfillKey(HEAD), 'closed'],
    ])
  })

  it('answers a parked looks-done question on a story filed after the commit its dry run read, and leaves the others (docketship#183)', async () => {
    const asked = (n: number) => `Story #${n} looks done at the head of the default branch: close it? A dry run of its Done-when at commit \`${HEAD}\` passed this item: test: x.`
    const r = rig({ issues: [open(183, { createdAt: '2026-12-13T11:30:00Z', parked: [asked(183)] }), open(11, { parked: [asked(11)] }), open(12, { createdAt: '2026-12-13T11:30:00Z', parked: ['Should a thread fix it? Options: (a) yes'] })], head: null })
    await r.pass()
    expect(r.retracted).toEqual([storyKey(183)])
  })
})
