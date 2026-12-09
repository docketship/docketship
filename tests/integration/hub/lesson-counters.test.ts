// docketship#4074 (reqts/lessons.md § A merge or a correction moves a lesson's counters). A Start press records the lesson ids its brief carried (the launch record and `carried` events); a merged story PR
// delivered by webhook credits `helped` to those lessons once per story; a curator `harmed` entry bumps `harmed`. The store is a temp SQLite file. The PR facts come from a fake port; no test touches `gh`, T3 or the network.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { createCurator, type CuratorOptions } from '../../../packages/hub/src/curator.ts'
import { createHubGithub } from '../../../packages/hub/src/github.ts'
import { createLessonCredit, type MergedPrFacts } from '../../../packages/hub/src/lesson-credit.ts'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { HubStore } from '../../../src/ports/hub-store.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { REPO, issue, rig, stopRigs, verb } from '../../helpers/hub-rig.js'
import { tmpDir } from '../../helpers/tmp.ts'

vi.setConfig({ testTimeout: 30_000 })

afterEach(async () => {
  await stopRigs()
})

const NOW = Date.parse('2026-11-06T12:00:00.000Z')
const STORY = `story:${REPO}#7`

const openStore = (): HubStore => openHubStore({ path: join(tmpDir('lesson-counters-'), 'hub.db') })
const seed = (store: HubStore, titles: readonly string[]): string[] =>
  titles.map((title) => store.lessons.add({ title, text: `${title}.`, repo: REPO, paths: [], source: {}, state: 'active', now: NOW }).lesson.id)

describe('a Start press records the lessons its brief carried', () => {
  const story = issue(7, { title: 'Cap the login retry', body: "## Done when\n- `test:` the backoff holds\n\n## Won't\n- Anything else.\n\n## Related\n- none found: x\n" })

  it('writes the carried ids to the launch record and a `carried` event for each, and a brief with no match writes neither', async () => {
    const store = openStore()
    const [retry] = seed(store, ['Cap the retry in one place'])
    seed(store, ['Regenerate the protobuf stubs after a schema edit'])
    const r = await rig({ issues: [story], betaThreads: [], venusThreads: [], hubOver: { hubStore: store } })

    const res = await verb(r, 7, 'start')
    expect(res.status, await res.clone().text()).toBe(200)

    const record = (await r.ledger.getRecords('launch', [STORY]))[STORY] as { lessons?: string[] } | undefined
    expect(record?.lessons).toEqual([retry])
    expect(store.lessons.carriedFor(STORY)).toEqual([retry])
    expect(store.lessons.get(retry!)?.lastUsedAt).toBe(NOW)
  })

  it('leaves the launch record without a `lessons` key when no lesson matched', async () => {
    const store = openStore()
    seed(store, ['Regenerate the protobuf stubs after a schema edit'])
    const r = await rig({ issues: [story], betaThreads: [], venusThreads: [], hubOver: { hubStore: store } })

    await verb(r, 7, 'start')

    const record = (await r.ledger.getRecords('launch', [STORY]))[STORY] as Record<string, unknown> | undefined
    expect(record).toBeDefined()
    expect(record).not.toHaveProperty('lessons')
    expect(store.lessons.carriedFor(STORY)).toEqual([])
  })
})

interface PrCase {
  reviews?: MergedPrFacts['reviews']
  comments?: MergedPrFacts['comments']
  failedChecks?: string[]
}

/** A hub github whose merged deliveries feed `createLessonCredit`; `deliver` sends one `pull_request closed` merged delivery for PR `number` and waits for the credit run. */
function creditRig(store: HubStore, cases: Record<number, PrCase> = {}) {
  const warns: string[] = []
  const reads: number[] = []
  const credit = createLessonCredit({
    lessons: store.lessons,
    facts: async (_repo, number) => {
      reads.push(number)
      const c = cases[number] ?? {}
      return { reviews: c.reviews ?? [], comments: c.comments ?? [], failedChecks: c.failedChecks ?? [] }
    },
    now: () => NOW,
    warn: (m) => void warns.push(m),
  })
  const pending: Array<Promise<void>> = []
  const github = createHubGithub({ store: createMemoryStateStore(), repos: [REPO], onMerged: (pr) => void pending.push(credit.onMerged(pr)) })
  const deliver = async (number: number, body: string, id = `d-${number}`): Promise<void> => {
    await github.applyDelivery({
      type: 'delivery', id, repo: REPO, event: 'pull_request', pr: number, updatedAt: '2026-11-09T12:00:00Z',
      state: { action: 'closed', pull_request: { number, title: `PR ${number}`, state: 'closed', draft: false, merged: true, head: { sha: 'abc1234', ref: `story/${number}` }, base: { ref: 'develop' }, updated_at: '2026-11-09T12:00:00Z', labels: [], body } },
    })
    await Promise.all(pending.splice(0))
  }
  return { deliver, warns, reads }
}

const carry = (store: HubStore, ids: readonly string[], story = STORY, threadId = 't-1'): void => store.lessons.carried(ids, { threadId, story, now: NOW })

describe('a merged story PR credits `helped` to each lesson its brief carried', () => {
  it('credits each carried lesson once when the PR has no human review comment, no CHANGES_REQUESTED review and no failed check', async () => {
    const store = openStore()
    const [a, b, notCarried] = seed(store, ['Cap the retry', 'Count each retry once', 'Unrelated lesson'])
    carry(store, [a!, b!])
    const r = creditRig(store)

    await r.deliver(700, 'Closes #7')

    expect([a, b, notCarried].map((id) => store.lessons.get(id!)?.helped)).toEqual([1, 1, 0])
  })

  it('changes nothing when the same merge is delivered again, or a second PR of the same story merges', async () => {
    const store = openStore()
    const [a] = seed(store, ['Cap the retry'])
    carry(store, [a!])
    const r = creditRig(store)

    await r.deliver(700, 'Closes #7', 'd-first')
    await r.deliver(700, 'Closes #7', 'd-redelivered')
    await r.deliver(701, 'Closes #7', 'd-second-pr')

    expect(store.lessons.get(a!)?.helped).toBe(1)
  })

  it('credits a story that a later launch carried the same lesson into once, not once per launch', async () => {
    const store = openStore()
    const [a] = seed(store, ['Cap the retry'])
    carry(store, [a!], STORY, 't-1')
    carry(store, [a!], STORY, 't-2')
    const r = creditRig(store)

    await r.deliver(700, 'Closes #7')

    expect(store.lessons.get(a!)?.helped).toBe(1)
  })

  it.each([
    ['a CHANGES_REQUESTED review by a person', { reviews: [{ state: 'CHANGES_REQUESTED', human: true }] }],
    ['a review comment by a person', { comments: [{ human: true }] }],
    ['a check that failed on the head', { failedChecks: ['unit'] }],
  ] as Array<[string, PrCase]>)('credits none when the PR has %s', async (_name, facts) => {
    const store = openStore()
    const [a] = seed(store, ['Cap the retry'])
    carry(store, [a!])
    const r = creditRig(store, { 700: facts })

    await r.deliver(700, 'Closes #7')

    expect(store.lessons.get(a!)?.helped).toBe(0)
  })

  it('ignores a review comment by a bot and an approving or commenting review by a person', async () => {
    const store = openStore()
    const [a] = seed(store, ['Cap the retry'])
    carry(store, [a!])
    const r = creditRig(store, { 700: { reviews: [{ state: 'APPROVED', human: true }, { state: 'COMMENTED', human: true }, { state: 'CHANGES_REQUESTED', human: false }], comments: [{ human: false }] } })

    await r.deliver(700, 'Closes #7')

    expect(store.lessons.get(a!)?.helped).toBe(1)
  })

  it('credits no lesson for a PR whose story launched no brief with lessons, and reads no PR facts', async () => {
    const store = openStore()
    const [a] = seed(store, ['Cap the retry'])
    carry(store, [a!], `story:${REPO}#8`)
    const r = creditRig(store)

    await r.deliver(700, 'Closes #7')
    await r.deliver(701, 'No closing keyword here')

    expect(store.lessons.get(a!)?.helped).toBe(0)
    expect(r.reads).toEqual([])
  })

  it('leaves the story creditable when the facts cannot be read, and logs why', async () => {
    const store = openStore()
    const [a] = seed(store, ['Cap the retry'])
    carry(store, [a!])
    const warns: string[] = []
    let fail = true
    const credit = createLessonCredit({ lessons: store.lessons, facts: async () => { if (fail) throw new Error('gh is down'); return { reviews: [], comments: [], failedChecks: [] } }, now: () => NOW, warn: (m) => void warns.push(m) })

    await credit.onMerged({ repo: REPO, number: 700, title: 't', body: 'Closes #7' })
    expect(store.lessons.get(a!)?.helped).toBe(0)
    expect(warns.join('\n')).toContain('gh is down')

    fail = false
    await credit.onMerged({ repo: REPO, number: 700, title: 't', body: 'Closes #7' })
    expect(store.lessons.get(a!)?.helped).toBe(1)
  })
})

describe('a curator `harmed` entry bumps `harmed` on that lesson', () => {
  function curatorRig(store: HubStore, harmed: Array<{ id: string; reason: string }>, carried: string[]) {
    const options: CuratorOptions = {
      curator: async () => ({ add: [], harmed }),
      digest: async () => 'user: no, revert that retry change',
      facts: async () => ({ repo: REPO, reviewComments: [], failingChecks: [], carried: carried.map((id) => ({ id, title: id })) }),
      lessons: store.lessons,
      runs: store.curator,
      now: () => NOW,
      warn: () => undefined,
    }
    return createCurator(options)
  }

  it('bumps `harmed` on a carried lesson once, even when the thread settles again', async () => {
    const store = openStore()
    const [a, b] = seed(store, ['Cap the retry', 'Count each retry once'])
    const curator = curatorRig(store, [{ id: a!, reason: 'followed, then corrected' }], [a!, b!])

    await curator.onSettled('t-1')
    await curator.onSettled('t-1')

    expect([a, b].map((id) => store.lessons.get(id!)?.harmed)).toEqual([1, 0])
  })

  it('bumps nothing for a lesson the brief did not carry', async () => {
    const store = openStore()
    const [a, other] = seed(store, ['Cap the retry', 'Unrelated lesson'])
    const curator = curatorRig(store, [{ id: other!, reason: 'x' }], [a!])

    await curator.onSettled('t-1')

    expect(store.lessons.get(other!)?.harmed).toBe(0)
  })

  it('bumps `harmed` once per thread: a second thread of the same lesson adds one more', async () => {
    const store = openStore()
    const [a] = seed(store, ['Cap the retry'])
    await curatorRig(store, [{ id: a!, reason: 'r' }], [a!]).onSettled('t-1')
    await curatorRig(store, [{ id: a!, reason: 'r' }], [a!]).onSettled('t-2')

    expect(store.lessons.get(a!)?.harmed).toBe(2)
  })
})
