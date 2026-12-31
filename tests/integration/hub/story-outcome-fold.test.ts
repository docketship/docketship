// docketship#4079 (reqts/lessons.md § Closed-story compaction): when a story closes, the hub folds its `## Guesses` and `## Parked` into one `## Outcome` line with one PATCH of the body. The events are the
// hub's own story close and a webhook `issues closed` delivery. On a hub that runs a curator, the fold waits for the records of the threads bound to the story. `gh` is a fake that holds the issues; no
// test reaches `gh`, git or T3.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { createGithubRunner } from '../../../packages/hub/src/automation-github.ts'
import { createCurator } from '../../../packages/hub/src/curator.ts'
import { createHubGithub } from '../../../packages/hub/src/github.ts'
import { startHubServer } from '../../../packages/hub/src/serve.ts'
import { createOutcomeFold, type OutcomeFoldOptions } from '../../../packages/hub/src/story-outcome-fold.ts'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { answerDone, appendGuess } from '../../../src/core/answer-pass.ts'
import { DEFAULT_REPO_POLICY, type AutomationAction } from '../../../src/core/model.ts'
import { threadIdFor } from '../../../src/core/work.ts'
import { unacceptedReviewItems } from '../../../src/producer/issue-graph/classify.ts'
import { acceptedItemComment, reviewItemKey } from '../../../src/core/review-items.ts'
import type { DeliverySink, DeliverySource } from '../../../src/producer/runtime/deliveries.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { issueUpdatedAt } from '../../helpers/fakes/concurrent-issue.ts'
import { healRig } from '../../helpers/hub-heal-rig.ts'
import { testRowFeed } from '../../helpers/hub-row-feed.ts'
import { issue, REPO, STORY, T0, THREAD } from '../../helpers/runtime-fixtures.ts'
import { tmpDir } from '../../helpers/tmp.ts'

const OTHER_THREAD = threadIdFor(STORY, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** Story 5 as it reads at its close: 3 guesses (one the answer pass wrote) and 1 answered parked bullet. */
const BODY = appendGuess(
  "Story 5.\n\n## Done when\n\n- [x] `test:` it works.\n\n## Won't\n\n- more.\n\n## Parked\n\n- Which flag stays?\n  - Answer (owner): the old one.\n\n## Guesses\n\n- Took the narrow reading.\n- Kept the old flag.\n",
  { threadId: THREAD, askedAt: '2026-11-20T10:00:00Z', question: 'Rename it?', answer: 'no', rejected: 'yes' },
)
const FOLDED = "Story 5.\n\n## Done when\n\n- [x] `test:` it works.\n\n## Won't\n\n- more.\n\n## Outcome\n\nPR #7 merged; 3 guesses, 1 parked, all answered <!-- answer-pass " + `${THREAD} 2026-11-20T10:00:00Z -->\n`

interface FakeIssue {
  state: 'open' | 'closed'
  body: string
  labels?: string[]
  comments?: string[]
}

/** The `gh` calls the fold makes, over issues held in memory. Story N was closed by merged PR 7 unless `merged` says otherwise. */
function fakeGh(issues: Record<number, FakeIssue>, over: { merged?: boolean; failPatch?: () => string | undefined; failComment?: () => string | undefined } = {}) {
  const calls: string[][] = []
  const patches: Array<{ number: number; body: string }> = []
  /** `comment` and `patch` in the order the writes arrived. */
  const writes: string[] = []
  const run = async (args: readonly string[]) => {
    calls.push([...args])
    const reply = (value: unknown) => ({ stdout: JSON.stringify(value), stderr: '' })
    const comments = args[0] === 'api' ? /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments(\?per_page=100&page=(\d+))?$/.exec(args[1] ?? '') : null
    if (comments !== null) {
      const held = issues[Number(comments[1])]!
      if (comments[2] !== undefined) return reply((held.comments ?? []).slice((Number(comments[3]) - 1) * 100, Number(comments[3]) * 100).map((body) => ({ body })))
      const failure = over.failComment?.()
      if (failure !== undefined) throw new Error(failure)
      ;(held.comments ??= []).push(args.find((a) => a.startsWith('body='))!.slice('body='.length))
      writes.push('comment')
      return reply({})
    }
    const path = args[0] === 'api' ? /^repos\/[^/]+\/[^/]+\/issues\/(\d+)$/.exec(args[1] ?? '') : null
    if (path !== null) {
      const number = Number(path[1])
      const held = issues[number]
      if (held === undefined) throw new Error('HTTP 404: Not Found')
      if (!args.includes('PATCH')) return reply({ number, state: held.state, body: held.body, labels: (held.labels ?? []).map((name) => ({ name })), updated_at: issueUpdatedAt(held.body, held.state) })
      const failure = over.failPatch?.()
      if (failure !== undefined) throw new Error(failure)
      const body = (args.find((a) => a.startsWith('body=')) ?? 'body=').slice('body='.length)
      held.body = body
      patches.push({ number, body })
      writes.push('patch')
      return reply({ number })
    }
    if (args[0] === 'issue' && args[1] === 'view') return reply({ closedByPullRequestsReferences: over.merged === false ? [] : [{ number: 7, repository: { name: REPO.split('/')[1], owner: { login: REPO.split('/')[0] } } }] })
    if (args[0] === 'pr' && args[1] === 'view') return reply({ state: 'MERGED' })
    return { stdout: '', stderr: '' }
  }
  return { run, calls, patches, writes }
}

const closedDelivery = (id: string) => ({
  type: 'delivery' as const, id, repo: REPO, event: 'issues', updatedAt: '2026-11-26T12:00:00Z',
  state: { action: 'closed', issue: { number: 5, title: 'Story 5', state: 'closed', state_reason: 'completed', body: BODY, labels: [], updated_at: '2026-11-26T12:00:00Z', created_at: '2026-11-01T08:00:00Z' } },
})

describe('the fold on a story close (docketship#4079)', () => {
  it('folds once across the hub’s own close and the webhook `issues closed` delivery for it', async () => {
    const heal = await healRig()
    // `close-claimed` closes the story through `gh issue close`; the fake then reads it closed.
    const issues: Record<number, FakeIssue> = { 5: { state: 'open', body: BODY } }
    const closing = fakeGh(issues)
    const runnerGh = {
      run: async (args: readonly string[]) => {
        if (args[0] === 'issue' && args[1] === 'close') issues[5]!.state = 'closed'
        return closing.run(args)
      },
    }
    const ownFold = createOutcomeFold({ gh: runnerGh, warn: (m) => void heal.warns.push(m) })
    const close: AutomationAction = { rule: 'close-claimed', threadId: THREAD, subject: STORY }
    const world = { github: { issues: [issue()], prs: [], envs: [], problem: null }, ledger: { launches: [], adopted: {}, snoozes: [], automation: [] }, policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autoMerge: false, risk: 'low' as const } } } }
    let offered = 0
    const runner = createGithubRunner({
      rowFeed: testRowFeed({ github: () => world.github, threads: () => [], ledger: () => world.ledger, policy: () => world.policy }, () => new Date(T0)),
      threads: { list: async () => [], command: async () => ({}) },
      github: () => ({ github: world.github, graphs: [] }),
      ledger: () => world.ledger,
      policy: () => world.policy,
      automation: heal.writer,
      claims: null,
      holds: async () => true,
      gh: runnerGh,
      reviewed: { get: () => undefined, has: () => false, mark: () => undefined },
      repoFile: async () => null,
      readBack: async () => ({ failed: [] }),
      inputs: { pendingRequests: () => new Set(), writableEpicIds: () => false, knownEpics: () => undefined, postMergeTrigger: async () => undefined, recoverStaleChecks: async () => undefined },
      due: () => (++offered === 1 ? [close] : []),
      onStoryClosed: (story) => ownFold.onStoryClosed(story),
      now: () => new Date(T0),
      newId: () => 'cmd-1',
      warn: (m) => void heal.warns.push(m),
    })
    await runner.pass()
    expect(closing.patches).toEqual([{ number: 5, body: FOLDED }])

    const webhook = createHubGithub({ store: createMemoryStateStore(), repos: [REPO], onIssueClosed: (story) => ownFold.onStoryClosed(story) })
    await webhook.applyDelivery(closedDelivery('d-after-own-close'))
    await ownFold.idle()
    expect(closing.patches).toHaveLength(1)
    expect(issues[5]!.body).not.toMatch(/^## (Guesses|Parked)/m)
    expect(answerDone(issues[5]!.body, THREAD, '2026-11-20T10:00:00Z')).toBe(true)
  })

  it('writes one PATCH when both events arrive at once', async () => {
    const gh = fakeGh({ 5: { state: 'closed', body: BODY } })
    const fold = createOutcomeFold({ gh })
    await Promise.all([fold.onStoryClosed({ repo: REPO, number: 5 }), fold.onStoryClosed({ repo: REPO, number: 5 })])
    expect(gh.patches).toEqual([{ number: 5, body: FOLDED }])
  })

  it('keeps an unanswered parked bullet on the closed story', async () => {
    const gh = fakeGh({ 5: { state: 'closed', body: BODY.replace('  - Answer (owner): the old one.\n', '') } })
    await createOutcomeFold({ gh }).onStoryClosed({ repo: REPO, number: 5 })
    expect(gh.patches[0]!.body).toContain('## Parked\n\n- Which flag stays?\n')
    expect(gh.patches[0]!.body).toContain('PR #7 merged; 3 guesses, 1 parked, 1 still open')
  })

  it('names no PR when no PR merged', async () => {
    const gh = fakeGh({ 5: { state: 'closed', body: BODY } }, { merged: false })
    await createOutcomeFold({ gh }).onStoryClosed({ repo: REPO, number: 5 })
    expect(gh.patches[0]!.body).toContain('\n3 guesses, 1 parked, all answered <!--')
  })

  it.each<[string, FakeIssue]>([
    ['an open story, such as one reopened since the event', { state: 'open', body: BODY }],
    ['an epic', { state: 'closed', body: BODY, labels: ['epic'] }],
    ['a body with no log section', { state: 'closed', body: 'Story 5.\n' }],
  ])('writes nothing for %s', async (_name, held) => {
    const before = held.body
    const gh = fakeGh({ 5: held })
    await createOutcomeFold({ gh }).onStoryClosed({ repo: REPO, number: 5 })
    expect(gh.patches).toEqual([])
    expect(held.body).toBe(before)
  })

  it('#4337: folds a body whose last Done-when item is owner: and is followed by Guesses', async () => {
    const gh = fakeGh({ 5: { state: 'closed', body: '## Done when\n\n- [x] `owner:` it reads well.\n\n## Guesses\n\n- one\n' } })
    await createOutcomeFold({ gh }).onStoryClosed({ repo: REPO, number: 5 })
    expect(gh.patches).toEqual([{ number: 5, body: '## Done when\n\n- [x] `owner:` it reads well.\n\n## Outcome\n\nPR #7 merged; 1 guess, 0 parked\n' }])
  })

  it('makes no gh call while the hub does not hold the github lease', async () => {
    const gh = fakeGh({ 5: { state: 'closed', body: BODY } })
    await createOutcomeFold({ gh, holds: async () => false }).onStoryClosed({ repo: REPO, number: 5 })
    expect(gh.calls).toEqual([])
  })

  it('logs and does not throw when the PATCH fails', async () => {
    const warns: string[] = []
    const gh = fakeGh({ 5: { state: 'closed', body: BODY } }, { failPatch: () => 'HTTP 502' })
    await expect(createOutcomeFold({ gh, warn: (m) => void warns.push(m) }).onStoryClosed({ repo: REPO, number: 5 })).resolves.toBeUndefined()
    expect(warns.join('\n')).toContain('HTTP 502')
  })
})

describe('a fold keeps an owner: item accepted under the old whole-tail key (docketship#4451)', () => {
  const OWNED = '## Done when\n\n- [x] `owner:` it reads well.\n\n## Guesses\n\n- one\n'
  /** The text an older bridge keyed the item by: the tag to the end of `OWNED`. */
  const OLD_TEXT = 'it reads well.\n\n## Guesses\n\n- one'
  const unaccepted = (held: FakeIssue) => unacceptedReviewItems({ body: held.body, comments: held.comments ?? [] }).map((item) => item.text)

  it.each<[string, FakeIssue]>([
    ['an accept comment', { state: 'closed', body: OWNED, comments: ['A note.', acceptedItemComment(OLD_TEXT)] }],
    ['a marker line an older bridge wrote in the body', { state: 'closed', body: `${OWNED}<!-- conductor-review-item:${reviewItemKey(OLD_TEXT)} accepted -->\n` }],
  ])('posts the new-key accept comment before the PATCH, for %s', async (_name, held) => {
    expect(unaccepted(held)).toEqual([])
    const gh = fakeGh({ 5: held })
    await createOutcomeFold({ gh }).onStoryClosed({ repo: REPO, number: 5 })
    expect(gh.writes).toEqual(['comment', 'patch'])
    expect(held.comments!.at(-1)).toBe(acceptedItemComment('it reads well.'))
    expect(held.body).toContain('## Outcome')
    expect(unaccepted(held)).toEqual([])
  })

  it('reads an accept comment past the first page of comments', async () => {
    const held: FakeIssue = { state: 'closed', body: OWNED, comments: [...Array.from({ length: 100 }, () => 'A note.'), acceptedItemComment(OLD_TEXT)] }
    const gh = fakeGh({ 5: held })
    await createOutcomeFold({ gh }).onStoryClosed({ repo: REPO, number: 5 })
    expect(gh.writes).toEqual(['comment', 'patch'])
  })

  it.each<[string, string[]]>([
    ['nobody accepted', ['A note.']],
    ['accepted under the new key', [acceptedItemComment('it reads well.')]],
    ['edited after the owner accepted it', [acceptedItemComment('it read badly.\n\n## Guesses\n\n- one')]],
    ['named by a comment whose marker keys other text', [acceptedItemComment(OLD_TEXT).replace(reviewItemKey(OLD_TEXT), '0123456789ab')]],
  ])('posts no comment for an item %s', async (_name, comments) => {
    const gh = fakeGh({ 5: { state: 'closed', body: OWNED, comments } })
    await createOutcomeFold({ gh }).onStoryClosed({ repo: REPO, number: 5 })
    expect(gh.writes).toEqual(['patch'])
  })

  it('writes no body when the new-key comment cannot be posted', async () => {
    const warns: string[] = []
    const held: FakeIssue = { state: 'closed', body: OWNED, comments: [acceptedItemComment(OLD_TEXT)] }
    const gh = fakeGh({ 5: held }, { failComment: () => 'HTTP 502' })
    await createOutcomeFold({ gh, warn: (m) => void warns.push(m) }).onStoryClosed({ repo: REPO, number: 5 })
    expect(gh.patches).toEqual([])
    expect(held.body).toBe(OWNED)
    expect(warns.join('\n')).toContain('HTTP 502')
  })
})

describe('the fold waits for the curator (docketship#4079)', () => {
  /** A real curator over a temp store, wired to the fold as `serve.ts` wires it. Each model call waits until the test releases that thread's. */
  function rig(bound: OutcomeFoldOptions['bound'] = async () => []) {
    const store = openHubStore({ path: join(tmpDir('outcome-fold-'), 'hub.db') })
    cleanups.push(() => store.close())
    const gh = fakeGh({ 5: { state: 'closed', body: BODY } })
    const release: Record<string, () => void> = {}
    const storyOf = () => ({ repo: REPO, number: 5 })
    const fold = createOutcomeFold({ gh, curator: store.curator, storyOf, bound })
    const curator = createCurator({
      curator: (input) => new Promise((resolve) => { release[input.digest] = () => resolve({ add: [], harmed: [] }) }),
      digest: async (threadId) => threadId,
      facts: async () => ({ repo: REPO, reviewComments: [], failingChecks: [], carried: [] }),
      lessons: store.lessons, runs: store.curator, now: () => 1, warn: () => undefined,
      onFinal: (threadId) => fold.onCuratorFinal(threadId),
    })
    const finish = async (threadId: string): Promise<void> => {
      await vi.waitFor(() => expect(release[threadId]).toBeDefined())
      const run = curator.onSettled(threadId)
      release[threadId]!()
      await run
      await fold.idle()
    }
    return { gh, fold, curator, finish }
  }

  it('does not fold while a bound thread’s record is pending, and folds once the last one turns final', async () => {
    const r = rig()
    void r.curator.onSettled(THREAD)
    void r.curator.onSettled(OTHER_THREAD)
    await r.fold.onStoryClosed({ repo: REPO, number: 5 })
    expect(r.gh.patches).toEqual([])
    await r.finish(THREAD)
    expect(r.gh.patches).toEqual([])
    await r.finish(OTHER_THREAD)
    expect(r.gh.patches).toEqual([{ number: 5, body: FOLDED }])
  })

  it('waits for a bound thread that has not settled, so has no record yet', async () => {
    const r = rig(async () => [{ threadId: THREAD, live: true }])
    await r.fold.onStoryClosed({ repo: REPO, number: 5 })
    expect(r.gh.patches).toEqual([])
    void r.curator.onSettled(THREAD)
    await r.finish(THREAD)
    expect(r.gh.patches).toHaveLength(1)
  })

  it('does not wait for a thread that settled before the hub ran a curator', async () => {
    const r = rig(async () => [{ threadId: THREAD, live: false }])
    await r.fold.onStoryClosed({ repo: REPO, number: 5 })
    expect(r.gh.patches).toHaveLength(1)
  })

  it('folds at the close on a hub that runs no curator, whatever its threads are doing', async () => {
    const gh = fakeGh({ 5: { state: 'closed', body: BODY } })
    await createOutcomeFold({ gh, bound: async () => [{ threadId: THREAD, live: true }] }).onStoryClosed({ repo: REPO, number: 5 })
    expect(gh.patches).toHaveLength(1)
  })
})

describe('the served hub (docketship#4079)', () => {
  async function startHub(over: { pendingCurator?: boolean } = {}) {
    const hubStore = openHubStore({ path: ':memory:' })
    const gh = fakeGh({ 5: { state: 'closed', body: BODY } })
    const release: Array<() => void> = []
    if (over.pendingCurator === true) hubStore.curator.put(THREAD, { state: 'pending', inputHash: null, outcome: null, at: 1 })
    let sink: DeliverySink | undefined
    const source: DeliverySource = { connect: (s) => { sink = s; s.connected([REPO]); return () => undefined } }
    const hub = await startHubServer({
      port: 0, token: 'test-token', version: 'test', store: createMemoryStateStore(), repos: () => [REPO], log: () => undefined, ledgerPollMs: 20, hubStore, source,
      allowCommands: true,
      gh: { run: (args) => gh.run(args) },
      automationOwner: { holds: async () => true },
      ...(over.pendingCurator === true
        ? { curator: { curator: () => new Promise((resolve) => void release.push(() => resolve({ add: [], harmed: [] }))), digest: async () => 'a correction', facts: async () => ({ repo: REPO, reviewComments: [], failingChecks: [], carried: [] }) } }
        : {}),
    })
    cleanups.push(() => hub.stop())
    const reads = (): number => gh.calls.filter((c) => c[1] === `repos/${REPO}/issues/5` && !c.includes('PATCH')).length
    return { gh, release, reads, deliver: (id: string) => sink?.delivery(closedDelivery(id)) }
  }

  it('folds a story on its webhook `issues closed` delivery, once for two deliveries', async () => {
    const r = await startHub()
    r.deliver('d-1')
    await vi.waitFor(() => expect(r.gh.patches).toEqual([{ number: 5, body: FOLDED }]), { timeout: 5000 })
    const readsAfterFirst = r.reads()
    r.deliver('d-2')
    await vi.waitFor(() => expect(r.reads()).toBeGreaterThan(readsAfterFirst), { timeout: 5000 })
    expect(r.gh.patches).toHaveLength(1)
  })

  it('holds the fold while the thread’s curator run is pending, and folds when it turns final', async () => {
    const r = await startHub({ pendingCurator: true })
    await vi.waitFor(() => expect(r.release).toHaveLength(1), { timeout: 5000 })
    r.deliver('d-1')
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(r.gh.patches).toEqual([])
    r.release[0]!()
    await vi.waitFor(() => expect(r.gh.patches).toHaveLength(1), { timeout: 5000 })
  })
})
