// docketship#2703 (reqts/hub-event-derive.md, rule 5): the launch runner evaluates the subjects its feed names plus its candidate pool, and counts running threads from a maintained per-repo count.
// 2,000 closed stories, one running story, three ready stories: a change to 3 rows evaluates those 3 and the pool, and the thread cap reads the count the changes moved.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { createLaunchRunner } from '../../../packages/hub/src/automation-launch.ts'
import { DEFAULT_REPO_POLICY, type GithubSnapshot, type IssueFacts, type LedgerSnapshot, type SubjectKey, type ThreadFacts } from '../../../src/core/model.js'
import { threadIdFor } from '../../../src/launch/ids.js'
import { createEffectClaims } from '../../../src/state/effect-claims.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { testRowFeed } from '../../helpers/hub-row-feed.js'
import { issueFacts, threadFacts } from '../../helpers/row-feed.js'

const NOW = new Date('2026-10-09T12:00:00.000Z')
const REPO = 'acme/widgets'
const storyKey = (n: number): SubjectKey => `story:${REPO}#${n}`
const ROWS = 2_000
const RUNNING = 1
const READY = [2, 3, 4]
const closedStory = (n: number, title = `Story ${n}`): IssueFacts =>
  issueFacts(REPO, n, { title, state: 'closed', stateReason: 'completed', closedAt: '2026-10-08T00:00:00Z', labels: [] })
const readyStory = (n: number): IssueFacts => issueFacts(REPO, n, { labels: ['approved'], createdAt: `2026-10-0${n}T00:00:00Z` })
const runningThread = (): ThreadFacts => threadFacts(threadIdFor(storyKey(RUNNING), 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'))

function rig() {
  const closed = Array.from({ length: ROWS }, (_, i) => closedStory(100 + i))
  const world = {
    issues: [issueFacts(REPO, RUNNING, { labels: ['approved'] }), ...READY.map(readyStory), ...closed] as IssueFacts[],
    threads: [runningThread()] as ThreadFacts[],
  }
  const github = (): GithubSnapshot => ({ issues: world.issues, prs: [], envs: [], problem: null })
  const ledger = (): LedgerSnapshot => ({ launches: [], snoozes: [], automation: [], adopted: {} })
  const policy = () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autostart: { max: 3, labels: ['approved'] } } } }) as never
  const rowFeed = testRowFeed({ github, threads: () => world.threads, ledger, policy }, () => NOW)
  const launched: string[] = []
  const evaluated: Array<Set<SubjectKey>> = []
  const runner = createLaunchRunner({
    sources: {
      github, threads: () => world.threads, ledger, policy, rowFeed,
      startQueue: () => [], autostartRepos: () => null, disabledRepos: () => [], threadLimitPrefs: () => ({ 'settings:thread-limits': JSON.stringify({ total: { reserveSlots: 0 } }) }), autostartLaunches: () => [], settle: async () => undefined,
    },
    holds: async () => true,
    launch: async (key) => (launched.push(key), { queued: false }),
    startNow: async () => undefined,
    effects: createEffectClaims({ store: createMemoryStateStore(), holder: 'hub', warn: () => undefined, now: () => NOW }),
    machine: 'beta',
    maxThreads: 2,
    now: () => NOW,
    newId: () => 'id',
    onEvaluate: (subjects) => evaluated.push(new Set(subjects)),
  })
  return { world, rowFeed, runner, launched, evaluated }
}

describe('the launch runner reads the rows its feed names and its candidate pool (docketship#2703)', () => {
  it('evaluates 3 changed subjects plus the pool of 2,000 rows, and the cap reads a maintained count', async () => {
    const r = rig()
    // Seed pass: one thread runs and the cap is 2, so the oldest ready story starts.
    await r.runner.pass()
    expect(r.launched).toEqual([storyKey(2)])
    // No row changed: the launch answered but its thread is not listed yet, so the cap is full and nothing starts.
    await r.runner.pass()
    expect(r.launched).toEqual([storyKey(2)])
    // The running story's thread ends and 2 closed stories are retitled: 3 rows change.
    r.world.threads = []
    r.world.issues = r.world.issues.map((i) => (i.number === RUNNING ? { ...i, state: 'closed', stateReason: 'completed', closedAt: '2026-10-09T11:00:00Z' } : i.number === 100 || i.number === 101 ? closedStory(i.number, 'Retitled') : i))
    r.evaluated.length = 0
    r.rowFeed.lookups.length = 0
    await r.runner.pass()
    // The running count fell from 1 to 0 (maintained from the changed row), so the free slot goes to the next ready story.
    expect(r.launched).toEqual([storyKey(2), storyKey(3)])
    const seen = new Set(r.evaluated.flatMap((s) => [...s]))
    const changed = new Set([storyKey(RUNNING), storyKey(100), storyKey(101)])
    const pool = new Set(READY.map(storyKey))
    expect(seen).toEqual(new Set([...changed, ...pool]))
    expect(new Set(r.rowFeed.lookups).size).toBeLessThanOrEqual(changed.size + pool.size)
    expect(r.rowFeed.lookups.every((key) => seen.has(key))).toBe(true)
  })

  it('names no function that derives or lists every row', () => {
    for (const file of ['automation-launch.ts', 'automation-launch-rules.ts', 'launch-pool.ts']) {
      const source = readFileSync(new URL(`../../../packages/hub/src/${file}`, import.meta.url), 'utf8')
      expect(source, file).not.toMatch(/\bhubInputs\b|\bderiveRows\b|\bcreateRowCache\b/)
    }
  })
})
