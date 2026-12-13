// LIVE-7 (#138): the hosted relay, built with esbuild and run in Miniflare against a fake GitHub.
// A bridge signs in once (POST /session), opens GET /bridge, and receives only deliveries for repos its
// GitHub user can see. The design contract is reqts/live-7-relay.md.

import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { ADD_ISSUE_COLUMN, ADD_PR_COLUMN, ADD_SENDER_COLUMN, ADD_STATE_COLUMN, ADD_UPDATED_AT_COLUMN, HAS_ISSUE_COLUMN, HAS_PR_COLUMN, HAS_SENDER_COLUMN, HAS_STATE_COLUMN, HAS_UPDATED_AT_COLUMN, CLAIM_UNCOVERED, PRUNE_DELIVERIES, PRUNE_UNCOVERED, SCHEMA, SELECT_DELIVERIES_AFTER } from '../../relay/src/schema.js'
import { deliveryFrame, type LoggedDelivery } from '../../relay/src/frame.js'
import { GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, startRelay, type RelayHarness } from '../helpers/relay-harness.js'

let relay: RelayHarness

beforeAll(async () => {
  relay = await startRelay()
}, 60_000)

afterEach(async () => {
  await relay.closeBridges()
})

afterAll(async () => {
  await relay?.stop()
})

const Ready = z.object({ type: z.literal('ready'), repos: z.array(z.string()), resumed: z.boolean(), head: z.string().nullable() })

const ready = (repos: string[], resumed: boolean, head: string | null) => ({ type: 'ready', repos, resumed, head })
const delivery = (id: string, repo: string, event = 'push', pr?: number, issue?: { issue: number; updatedAt?: string }) => ({
  type: 'delivery',
  id,
  repo,
  event,
  ...(pr === undefined ? {} : { pr }),
  ...(issue ?? {}),
})

/** Signs the account in and opens a bridge; resolves once the `ready` frame has arrived. */
async function bridgeFor(account: { token: string }, refreshToken?: string) {
  const { session } = await relay.signIn(account.token, refreshToken)
  const bridge = relay.connect(session)
  const [first] = await bridge.waitFor(1)
  return { session, bridge, ready: Ready.parse(first) }
}

describe('POST /session and GET /bridge', () => {
  it('streams a signed-in bridge only deliveries for repos in its user installations', async () => {
    const org = relay.uid('org')
    const bulk = Array.from({ length: 150 }, (_, index) => `${org}-bulk/repo-${index}`)
    const alice = relay.github.addAccount(relay.uid('alice'), [[`${org}/api`, `${org}/web`], bulk])
    const mark = relay.github.calls.length

    const { session, login } = await relay.signIn(alice.token)
    expect(login).toBe(alice.login)
    expect(session).not.toBe(alice.token)

    const bridge = relay.connect(session)
    const [first] = await bridge.waitFor(1)
    const opened = Ready.parse(first)
    expect(opened.resumed).toBe(false)
    expect([...opened.repos].sort()).toEqual([`${org}/api`, `${org}/web`, ...bulk].sort())

    const [inside, outside, lastPage] = [relay.uid('d'), relay.uid('d'), relay.uid('d')]
    await relay.deliver({ id: inside, repo: `${org}/api` })
    await relay.deliver({ id: outside, repo: `${org}-other/secret` })
    await relay.deliver({ id: lastPage, repo: `${org}-bulk/repo-149`, event: 'issues' })

    await bridge.waitFor(3)
    expect(bridge.frames.slice(1).map((frame) => JSON.parse(frame))).toEqual([
      delivery(inside, `${org}/api`),
      delivery(lastPage, `${org}-bulk/repo-149`, 'issues'),
    ])

    const used = relay.github.calls.slice(mark)
    const check = used.find((call) => call.path === `/applications/${GITHUB_CLIENT_ID}/token`)
    expect(check?.method).toBe('POST')
    expect(check?.basic).toBe(`${GITHUB_CLIENT_ID}:${GITHUB_CLIENT_SECRET}`)
    expect(JSON.parse(check?.body ?? '')).toEqual({ access_token: alice.token })
    const listings = used.filter((call) => call.path.startsWith('/user/'))
    expect(listings.every((call) => call.token === alice.token)).toBe(true)
    expect(used.map((call) => call.path)).toContain('/user/installations')
    const bulkPages = used.filter((call) => call.path === `/user/installations/${alice.installations[1]?.id}/repositories`)
    expect(bulkPages.map((call) => new URLSearchParams(call.search).get('page'))).toEqual(['1', '2'])
    expect(bulkPages.every((call) => new URLSearchParams(call.search).get('per_page') === '100')).toBe(true)
  })

  it('keeps two signed-in users apart: each bridge streams only its own user repos', async () => {
    const org = relay.uid('org')
    const alice = relay.github.addAccount(relay.uid('alice'), [[`${org}/alice-only`, `${org}/shared`]])
    const bob = relay.github.addAccount(relay.uid('bob'), [[`${org}/bob-only`, `${org}/shared`]])
    const a = await bridgeFor(alice)
    const b = await bridgeFor(bob)
    expect(a.session).not.toBe(b.session)

    const [forAlice, forBob, forBoth] = [relay.uid('d'), relay.uid('d'), relay.uid('d')]
    await relay.deliver({ id: forAlice, repo: `${org}/alice-only` })
    await relay.deliver({ id: forBob, repo: `${org}/bob-only` })
    await relay.deliver({ id: forBoth, repo: `${org}/shared` })

    await a.bridge.waitFor(3)
    await b.bridge.waitFor(3)
    expect(a.bridge.frames.slice(1).map((frame) => JSON.parse(frame))).toEqual([
      delivery(forAlice, `${org}/alice-only`),
      delivery(forBoth, `${org}/shared`),
    ])
    expect(b.bridge.frames.slice(1).map((frame) => JSON.parse(frame))).toEqual([
      delivery(forBob, `${org}/bob-only`),
      delivery(forBoth, `${org}/shared`),
    ])
  })

  it('answers 401 to a request without a valid bridge session', async () => {
    const alice = relay.github.addAccount(relay.uid('alice'), [['acme/api']])
    const { session } = await relay.signIn(alice.token)

    const statuses = [
      await relay.upgradeStatus(),
      await relay.upgradeStatus('Bearer not-a-session'),
      await relay.upgradeStatus(`Bearer ${alice.token}`),
    ]
    expect(statuses).toEqual([401, 401, 401])
    expect(await relay.upgradeStatus(`Bearer ${session}`)).toBe(101)

    const refused = relay.connect('not-a-session')
    await expect(refused.opened).rejects.toThrow()
  })

  it('answers 401 to POST /session when GitHub rejects the token, and 400 to a body without one', async () => {
    const rejected = await relay.postSession({ githubToken: 'ghu_never_issued' })
    expect(rejected.status).toBe(401)
    const malformed = await relay.postSession({ refreshToken: 'ghr_only' })
    expect(malformed.status).toBe(400)
  })

  it('answers 401 to POST /session for a token that belongs to another GitHub App', async () => {
    const stranger = relay.github.addAccount(relay.uid('stranger'), [['acme/api']], { app: 'other' })
    const mark = relay.github.calls.length

    const response = await relay.postSession({ githubToken: stranger.token })
    expect(response.status).toBe(401)
    expect(relay.github.calls.slice(mark).map((call) => call.path)).toEqual([`/applications/${GITHUB_CLIENT_ID}/token`])
    expect(await relay.upgradeStatus(`Bearer ${stranger.token}`)).toBe(401)
  })

  it.each([
    ['a 503 from GitHub', { status: 503, body: { message: 'Service Unavailable' } }, /check-a-token answered 503/],
    ['a 401 for the relay own client credentials', { status: 401, body: { message: 'Bad credentials' } }, /check-a-token answered 401/],
  ])('answers 502 and logs the detail when the token check gets %s', async (_name, reply, detail) => {
    const alice = relay.github.addAccount(relay.uid('alice'), [['acme/api']])
    relay.github.answerNext(`/applications/${GITHUB_CLIENT_ID}/token`, reply)
    const mark = relay.logs.length

    expect((await relay.postSession({ githubToken: alice.token })).status).toBe(502)
    await relay.waitForLog(detail, mark)
  })

  it('keeps the session of each of six bridges signed in as one user open (#1593)', async () => {
    const alice = relay.github.addAccount(relay.uid('alice'), [['acme/api']])
    const sessions: string[] = []
    for (let index = 0; index < 6; index += 1) sessions.push((await relay.signIn(alice.token)).session)

    const statuses: number[] = []
    for (const session of sessions) statuses.push(await relay.upgradeStatus(`Bearer ${session}`))
    expect(statuses).toEqual([101, 101, 101, 101, 101, 101])
  })

  it('keeps only the newest 25 sessions of a user and leaves another user sessions alone', async () => {
    const alice = relay.github.addAccount(relay.uid('alice'), [['acme/api']])
    const bob = relay.github.addAccount(relay.uid('bob'), [['acme/api']])
    const { session: bobSession } = await relay.signIn(bob.token)
    const sessions: string[] = []
    for (let index = 0; index < 27; index += 1) sessions.push((await relay.signIn(alice.token)).session)

    const statuses: number[] = []
    for (const session of sessions) statuses.push(await relay.upgradeStatus(`Bearer ${session}`))
    expect(statuses).toEqual([401, 401, ...Array<number>(25).fill(101)])
    expect(await relay.upgradeStatus(`Bearer ${bobSession}`)).toBe(101)
  })

  it('replays every later delivery the user may see, in order, to a bridge that reconnects with delivery id X', async () => {
    const org = relay.uid('org')
    const alice = relay.github.addAccount(relay.uid('alice'), [[`${org}/seen`]])
    const { session } = await relay.signIn(alice.token)
    const [d1, d2, d3, d4, d5, d6, d7] = [relay.uid('d'), relay.uid('d'), relay.uid('d'), relay.uid('d'), relay.uid('d'), relay.uid('d'), relay.uid('d')]
    const seen = `${org}/seen`
    const hidden = `${org}/hidden`

    const first = relay.connect(session)
    await first.waitFor(1)
    await relay.deliver({ id: d1, repo: seen })
    await relay.deliver({ id: d2, repo: hidden })
    await relay.deliver({ id: d3, repo: seen })
    await first.waitFor(3)
    first.close()
    await first.closed

    await relay.deliver({ id: d4, repo: seen })
    await relay.deliver({ id: d5, repo: hidden })
    await relay.deliver({ id: d6, repo: seen, event: 'issues' })

    const second = relay.connect(session, d1)
    expect(await second.waitFor(4)).toEqual([
      ready([seen], true, d6),
      delivery(d3, seen),
      delivery(d4, seen),
      delivery(d6, seen, 'issues'),
    ])
    await relay.deliver({ id: d7, repo: seen })
    expect(await second.waitFor(5)).toHaveLength(5)
    expect(JSON.parse(second.frames[4] ?? '')).toEqual(delivery(d7, seen))
    expect(second.frames).toHaveLength(5)
  })

  it('sends resumed false and replays nothing when after names a delivery the log does not hold, or is absent', async () => {
    const org = relay.uid('org')
    const alice = relay.github.addAccount(relay.uid('alice'), [[`${org}/seen`]])
    const { session } = await relay.signIn(alice.token)
    const first = relay.uid('d')
    expect((await relay.deliver({ id: first, repo: `${org}/seen` })).status).toBe(202)

    const unknown = relay.connect(session, 'delivery-the-log-never-held')
    expect(await unknown.waitFor(1)).toEqual([ready([`${org}/seen`], false, first)])
    const absent = relay.connect(session)
    expect(await absent.waitFor(1)).toEqual([ready([`${org}/seen`], false, first)])
    const next = relay.uid('d')
    await relay.deliver({ id: next, repo: `${org}/seen` })
    await unknown.waitFor(2)
    expect(unknown.frames.map((frame) => JSON.parse(frame))).toEqual([ready([`${org}/seen`], false, first), delivery(next, `${org}/seen`)])
  })

  it('resumes from a delivery id the user may not see, replaying the later deliveries the user may see', async () => {
    const org = relay.uid('org')
    const seen = `${org}/seen`
    const alice = relay.github.addAccount(relay.uid('alice'), [[seen]])
    const { session } = await relay.signIn(alice.token)
    const [hiddenAnchor, visible, hiddenTail, visibleTail] = [relay.uid('d'), relay.uid('d'), relay.uid('d'), relay.uid('d')]
    await relay.deliver({ id: hiddenAnchor, repo: `${org}/hidden` })
    await relay.deliver({ id: visible, repo: seen })
    await relay.deliver({ id: hiddenTail, repo: `${org}/hidden` })
    await relay.deliver({ id: visibleTail, repo: seen, event: 'issues' })

    const bridge = relay.connect(session, hiddenAnchor)
    expect(await bridge.waitFor(3)).toEqual([
      ready([seen], true, visibleTail),
      delivery(visible, seen),
      delivery(visibleTail, seen, 'issues'),
    ])
  })

  it('replays nothing and sends resumed true when after names the newest delivery', async () => {
    const org = relay.uid('org')
    const seen = `${org}/seen`
    const alice = relay.github.addAccount(relay.uid('alice'), [[seen]])
    const { session } = await relay.signIn(alice.token)
    const [older, newest, live] = [relay.uid('d'), relay.uid('d'), relay.uid('d')]
    await relay.deliver({ id: older, repo: seen })
    await relay.deliver({ id: newest, repo: seen })

    const bridge = relay.connect(session, newest)
    expect(await bridge.waitFor(1)).toEqual([ready([seen], true, newest)])
    await relay.deliver({ id: live, repo: seen })
    expect(await bridge.waitFor(2)).toEqual([ready([seen], true, newest), delivery(live, seen)])
  })

  it('sends head null on an empty log and the newest logged delivery id once the log holds deliveries', async () => {
    const fresh = await startRelay()
    try {
      const alice = fresh.github.addAccount(fresh.uid('alice'), [['acme/api']])
      const { session } = await fresh.signIn(alice.token)

      const empty = fresh.connect(session)
      expect(await empty.waitFor(1)).toEqual([ready(['acme/api'], false, null)])
      const [one, two, hidden] = [fresh.uid('d'), fresh.uid('d'), fresh.uid('d')]
      await fresh.deliver({ id: one, repo: 'acme/api' })
      await fresh.deliver({ id: two, repo: 'acme/api' })
      await fresh.deliver({ id: hidden, repo: 'someone/else' })

      const later = fresh.connect(session)
      expect(await later.waitFor(1)).toEqual([ready(['acme/api'], false, hidden)])
    } finally {
      await fresh.stop()
    }
  }, 60_000)

  it('answers GitHub with 202 inside 10 seconds while every bridge is disconnected, and keeps the delivery for the next bridge', async () => {
    const org = relay.uid('org')
    const alice = relay.github.addAccount(relay.uid('alice'), [[`${org}/seen`]])
    const { session } = await relay.signIn(alice.token)
    const [anchor, offline] = [relay.uid('d'), relay.uid('d')]

    const online = relay.connect(session)
    await online.waitFor(1)
    await relay.deliver({ id: anchor, repo: `${org}/seen` })
    await online.waitFor(2)
    online.close()
    await online.closed

    const started = Date.now()
    const response = await relay.deliver({ id: offline, repo: `${org}/seen` })
    expect(response.status).toBe(202)
    // 10 s is GitHub's own webhook timeout; the relay has no timer of its own, and this delivery takes about 20 ms, so a 500x margin holds at load average 100.
    expect(Date.now() - started).toBeLessThan(10_000)

    const next = relay.connect(session, anchor)
    expect(await next.waitFor(2)).toEqual([ready([`${org}/seen`], true, offline), delivery(offline, `${org}/seen`)])
  })

  it('answers GitHub 202 inside 10 seconds while GitHub hangs, even with a bridge stuck waiting on it', async () => {
    const org = relay.uid('org')
    const seen = `${org}/seen`
    const alice = relay.github.addAccount(relay.uid('alice'), [[seen]])
    const { session } = await relay.signIn(alice.token)
    const [early, whileStalled] = [relay.uid('d'), relay.uid('d')]
    expect((await relay.deliver({ id: early, repo: seen })).status).toBe(202)

    const online = relay.connect(session, early)
    expect(await online.waitFor(1)).toEqual([ready([seen], true, early)])
    const release = relay.github.stall()
    const waiting = relay.connect(session)
    try {
      const started = Date.now()
      const response = await relay.deliver({ id: whileStalled, repo: seen })
      expect(response.status).toBe(202)
      // 10 s is GitHub's own webhook timeout; the relay has no timer of its own, so a delivery that waited on the stalled GitHub would not answer until `release()` below, and this one takes about 20 ms (500x margin at load average 100).
      expect(Date.now() - started).toBeLessThan(10_000)
      expect(await online.waitFor(2)).toEqual([ready([seen], true, early), delivery(whileStalled, seen)])
    } finally {
      release()
    }
    expect(await waiting.waitFor(1)).toEqual([ready([seen], false, whileStalled)])
  })
})

describe('POST /github/webhook', () => {
  it('answers 401 to a missing, forged or mismatched X-Hub-Signature-256 and reaches no socket', async () => {
    const org = relay.uid('org')
    const seen = `${org}/seen`
    const alice = relay.github.addAccount(relay.uid('alice'), [[seen]])
    const { session, bridge } = await bridgeFor(alice)
    const [forged, unsigned, mismatched, valid] = [relay.uid('bad'), relay.uid('bad'), relay.uid('bad'), relay.uid('d')]

    const results = [
      await relay.deliver({ id: forged, repo: seen, signWith: 'not-the-secret' }),
      await relay.deliver({ id: unsigned, repo: seen, signWith: null }),
      await relay.deliver({ id: mismatched, repo: seen, tamperedBody: JSON.stringify({ repository: { full_name: seen } }) }),
    ]
    expect(results.map((response) => response.status)).toEqual([401, 401, 401])
    expect((await relay.deliver({ id: valid, repo: seen })).status).toBe(202)

    await bridge.waitFor(2)
    expect(bridge.frames.slice(1).map((frame) => JSON.parse(frame))).toEqual([delivery(valid, seen)])
    expect(bridge.frames).toHaveLength(2)

    for (const id of [forged, unsigned, mismatched]) {
      const probe = relay.connect(session, id)
      expect(await probe.waitFor(1)).toEqual([ready([seen], false, valid)])
    }
  })

  it('answers 401 to a forged or unsigned delivery before the Durable Object is called', async () => {
    const guarded = await startRelay({ wakeTripwire: true })
    try {
      const forged = await guarded.deliver({ id: 'forged-1', repo: 'acme/api', signWith: 'not-the-secret' })
      const unsigned = await guarded.deliver({ id: 'unsigned-1', repo: 'acme/api', signWith: null })
      expect([forged.status, unsigned.status]).toEqual([401, 401])
      // A signed delivery reaches the Durable Object, which throws on wake: the tripwire is live.
      expect((await guarded.deliver({ id: 'signed-1', repo: 'acme/api' })).status).toBe(500)
    } finally {
      await guarded.stop()
    }
  }, 60_000)

  it('logs a repeated X-GitHub-Delivery once and sends it once', async () => {
    const org = relay.uid('org')
    const seen = `${org}/seen`
    const alice = relay.github.addAccount(relay.uid('alice'), [[seen]])
    const { session, bridge } = await bridgeFor(alice)
    const [anchor, repeated, tail] = [relay.uid('d'), relay.uid('d'), relay.uid('d')]

    await relay.deliver({ id: anchor, repo: seen })
    expect((await relay.deliver({ id: repeated, repo: seen })).status).toBe(202)
    expect((await relay.deliver({ id: repeated, repo: seen })).status).toBe(202)
    await relay.deliver({ id: tail, repo: seen })

    await bridge.waitFor(4)
    expect(bridge.frames.slice(1).map((frame) => JSON.parse(frame))).toEqual([
      delivery(anchor, seen),
      delivery(repeated, seen),
      delivery(tail, seen),
    ])

    const replay = relay.connect(session, anchor)
    expect(await replay.waitFor(3)).toEqual([ready([seen], true, tail), delivery(repeated, seen), delivery(tail, seen)])
    expect(replay.frames).toHaveLength(3)
  })

  it('sends the number a pull_request delivery names as pr on the live frame', async () => {
    const org = relay.uid('org')
    const seen = `${org}/seen`
    const alice = relay.github.addAccount(relay.uid('alice'), [[seen]])
    const { bridge } = await bridgeFor(alice)
    const [opened, reviewed] = [relay.uid('d'), relay.uid('d')]

    await relay.deliver({ id: opened, repo: seen, event: 'pull_request', payload: { action: 'opened', number: 42, repository: { full_name: seen } } })
    await relay.deliver({
      id: reviewed,
      repo: seen,
      event: 'pull_request_review',
      payload: { action: 'submitted', pull_request: { number: 7 }, repository: { full_name: seen } },
    })

    await bridge.waitFor(3)
    expect(bridge.frames.slice(1).map((frame) => JSON.parse(frame))).toEqual([
      delivery(opened, seen, 'pull_request', 42),
      delivery(reviewed, seen, 'pull_request_review', 7),
    ])
  })

  it('sends the one pull request a check_run names as pr, and carries every number in the state when it names several', async () => {
    const org = relay.uid('org')
    const seen = `${org}/seen`
    const alice = relay.github.addAccount(relay.uid('alice'), [[seen]])
    const { bridge } = await bridgeFor(alice)
    const [one, two, none] = [relay.uid('d'), relay.uid('d'), relay.uid('d')]
    const run = (pullRequests: Array<{ number: number }>) => ({ action: 'completed', check_run: { name: 'unit', pull_requests: pullRequests }, repository: { full_name: seen } })

    await relay.deliver({ id: one, repo: seen, event: 'check_run', payload: run([{ number: 5 }]) })
    await relay.deliver({ id: two, repo: seen, event: 'check_run', payload: run([{ number: 5 }, { number: 6 }]) })
    await relay.deliver({ id: none, repo: seen, event: 'check_run', payload: run([]) })

    await bridge.waitFor(4)
    const frames = bridge.frames.slice(1).map((frame) => JSON.parse(frame) as { pr?: number; state: { check_run: { pull_requests: Array<{ number: number }> } } })
    expect(frames.map((frame) => frame.pr)).toEqual([5, undefined, undefined])
    expect(frames[1]?.state.check_run.pull_requests.map((pr) => pr.number)).toEqual([5, 6])
  })

  it('sends the id and body of a pull_request_review_comment and a pull_request_review (and its PR number) in the state patch', async () => {
    const org = relay.uid('org')
    const seen = `${org}/seen`
    const alice = relay.github.addAccount(relay.uid('alice'), [[seen]])
    const { bridge } = await bridgeFor(alice)
    const [comment, review] = [relay.uid('d'), relay.uid('d')]

    await relay.deliver({ id: comment, repo: seen, event: 'pull_request_review_comment', payload: { action: 'created', pull_request: { number: 7 }, comment: { id: 31, body: 'inline', path: 'a.ts' }, repository: { full_name: seen } } })
    await relay.deliver({ id: review, repo: seen, event: 'pull_request_review', payload: { action: 'submitted', pull_request: { number: 7 }, review: { id: 55, body: 'overall', state: 'commented' }, repository: { full_name: seen } } })

    await bridge.waitFor(3)
    const frames = bridge.frames.slice(1).map((frame) => JSON.parse(frame) as { state?: unknown })
    expect(frames[0]?.state).toEqual({ action: 'created', comment: { id: 31, body: 'inline' } })
    expect(frames[1]?.state).toEqual({ action: 'submitted', pull_request: { number: 7 }, review: { id: 55, body: 'overall' } })
  })

  it('sends no pr field on the frame of a delivery that names no pull request', async () => {
    const org = relay.uid('org')
    const seen = `${org}/seen`
    const alice = relay.github.addAccount(relay.uid('alice'), [[seen]])
    const { bridge } = await bridgeFor(alice)
    const [pushed, issue] = [relay.uid('d'), relay.uid('d')]

    await relay.deliver({ id: pushed, repo: seen })
    await relay.deliver({ id: issue, repo: seen, event: 'issues', payload: { action: 'opened', issue: { number: 9 }, number: 9, repository: { full_name: seen } } })

    await bridge.waitFor(3)
    const frames = bridge.frames.slice(1).map((frame) => JSON.parse(frame) as Record<string, unknown>)
    expect(frames).toEqual([delivery(pushed, seen), { ...delivery(issue, seen, 'issues', undefined, { issue: 9 }), event: 'issues', state: { action: 'opened', issue: { number: 9 } } }])
    expect(frames.map((frame) => 'pr' in frame)).toEqual([false, false])
  })

  it('sends the state patch of GitHub\'s own sub_issues payloads (docketship#2758 linked under #2389)', async () => {
    const org = relay.uid('org')
    const seen = `${org}/seen`
    const alice = relay.github.addAccount(relay.uid('alice'), [[seen]])
    const { bridge } = await bridgeFor(alice)
    const ids = [relay.uid('d'), relay.uid('d')]
    const names = ['sub_issue_added', 'parent_issue_added']
    for (const [index, name] of names.entries()) {
      const payload = JSON.parse(readFileSync(new URL(`../fixtures/github-webhooks/sub-issues-${name}.json`, import.meta.url), 'utf8')) as Record<string, unknown>
      await relay.deliver({ id: ids[index] as string, repo: seen, event: 'sub_issues', payload: { ...payload, repository: { full_name: seen } } })
    }
    await bridge.waitFor(3)
    const frames = bridge.frames.slice(1).map((frame) => JSON.parse(frame) as { event?: string; state?: { action?: string; sub_issue?: { number?: number }; parent_issue?: { number?: number } } })
    expect(frames.map((frame) => [frame.event, frame.state?.action, frame.state?.sub_issue?.number, frame.state?.parent_issue?.number])).toEqual([
      ['sub_issues', 'sub_issue_added', 2758, 2389],
      ['sub_issues', 'parent_issue_added', 2758, 2389],
    ])
  })

  it('logs a sub_issues delivery whose payload carries no sub_issue, so no state patch can be sent', async () => {
    const org = relay.uid('org')
    const seen = `${org}/seen`
    const id = relay.uid('d')
    const mark = relay.logs.length
    await relay.deliver({ id, repo: seen, event: 'sub_issues', payload: { action: 'sub_issue_added', repository: { full_name: seen } } })
    await relay.waitForLog(new RegExp(`delivery ${id} \\(sub_issues\\) for ${seen} carries no state patch`), mark)
  })

  it('replays a pull_request delivery with the same pr as its live frame', async () => {
    const org = relay.uid('org')
    const seen = `${org}/seen`
    const alice = relay.github.addAccount(relay.uid('alice'), [[seen]])
    const { session, bridge } = await bridgeFor(alice)
    const [anchor, opened, pushed] = [relay.uid('d'), relay.uid('d'), relay.uid('d')]

    await relay.deliver({ id: anchor, repo: seen })
    await relay.deliver({ id: opened, repo: seen, event: 'pull_request', payload: { action: 'opened', number: 42, repository: { full_name: seen } } })
    await relay.deliver({ id: pushed, repo: seen })
    await bridge.waitFor(4)
    const live = bridge.frames.slice(2, 4).map((frame) => JSON.parse(frame))

    const replay = relay.connect(session, anchor)
    expect(await replay.waitFor(3)).toEqual([ready([seen], true, pushed), delivery(opened, seen, 'pull_request', 42), delivery(pushed, seen)])
    expect(replay.frames.slice(1).map((frame) => JSON.parse(frame))).toEqual(live)
  })

  it('sends the issue number and updated_at of an issues delivery on the live frame', async () => {
    const org = relay.uid('org')
    const seen = `${org}/seen`
    const alice = relay.github.addAccount(relay.uid('alice'), [[seen]])
    const { bridge } = await bridgeFor(alice)
    const [opened, commented] = [relay.uid('d'), relay.uid('d')]

    await relay.deliver({
      id: opened,
      repo: seen,
      event: 'issues',
      payload: { action: 'opened', issue: { number: 9, updated_at: '2026-10-09T01:02:03Z' }, repository: { full_name: seen } },
    })
    await relay.deliver({
      id: commented,
      repo: seen,
      event: 'issue_comment',
      payload: { action: 'created', issue: { number: 11, updated_at: '2026-10-09T02:03:04Z' }, repository: { full_name: seen } },
    })

    await bridge.waitFor(3)
    expect(bridge.frames.slice(1).map((frame) => JSON.parse(frame))).toEqual([
      { ...delivery(opened, seen, 'issues', undefined, { issue: 9, updatedAt: '2026-10-09T01:02:03Z' }), event: 'issues', state: { action: 'opened', issue: { number: 9, updated_at: '2026-10-09T01:02:03Z' } } },
      delivery(commented, seen, 'issue_comment', undefined, { issue: 11, updatedAt: '2026-10-09T02:03:04Z' }),
    ])
  })

  it('sends the sender login and type of every event on the live frame and on its replay, and no sender when the payload has none', async () => {
    const org = relay.uid('org')
    const seen = `${org}/seen`
    const alice = relay.github.addAccount(relay.uid('alice'), [[seen]])
    const { session, bridge } = await bridgeFor(alice)
    const [anchor, commented, pushed, bare] = [relay.uid('d'), relay.uid('d'), relay.uid('d'), relay.uid('d')]

    await relay.deliver({ id: anchor, repo: seen })
    await relay.deliver({
      id: commented,
      repo: seen,
      event: 'issue_comment',
      payload: { action: 'created', issue: { number: 11 }, comment: { body: 'hi' }, sender: { login: 'docketship[bot]', type: 'Bot', id: 7 }, repository: { full_name: seen } },
    })
    await relay.deliver({ id: pushed, repo: seen, event: 'push', payload: { sender: { login: 'maintainer', type: 'User' }, repository: { full_name: seen } } })
    await relay.deliver({ id: bare, repo: seen, event: 'push', payload: { sender: { type: 7 }, repository: { full_name: seen } } })
    await bridge.waitFor(5)
    const live = bridge.frames.slice(2, 5).map((frame) => JSON.parse(frame) as Record<string, unknown>)
    expect(live.map((frame) => frame.sender)).toEqual([{ login: 'docketship[bot]', type: 'Bot' }, { login: 'maintainer', type: 'User' }, undefined])

    const replay = relay.connect(session, anchor)
    await replay.waitFor(4)
    expect(replay.frames.slice(1).map((frame) => JSON.parse(frame))).toEqual(live)
  })

  it('sends no issue on a comment on a pull request, and no updatedAt when the payload carries none', async () => {
    const org = relay.uid('org')
    const seen = `${org}/seen`
    const alice = relay.github.addAccount(relay.uid('alice'), [[seen]])
    const { bridge } = await bridgeFor(alice)
    const [onPr, malformed] = [relay.uid('d'), relay.uid('d')]

    await relay.deliver({
      id: onPr,
      repo: seen,
      event: 'issue_comment',
      payload: { action: 'created', issue: { number: 5, updated_at: '2026-10-09T01:02:03Z', pull_request: { url: 'x' } }, repository: { full_name: seen } },
    })
    await relay.deliver({ id: malformed, repo: seen, event: 'issues', payload: { action: 'opened', issue: { number: -3, updated_at: 7 }, repository: { full_name: seen } } })

    await bridge.waitFor(3)
    expect(bridge.frames.slice(1).map((frame) => JSON.parse(frame))).toEqual([delivery(onPr, seen, 'issue_comment'), delivery(malformed, seen, 'issues')])
  })

  it('replays an issues delivery with the same issue and updatedAt as its live frame, and a delivery with neither without them', async () => {
    const org = relay.uid('org')
    const seen = `${org}/seen`
    const alice = relay.github.addAccount(relay.uid('alice'), [[seen]])
    const { session, bridge } = await bridgeFor(alice)
    const [anchor, edited, pushed] = [relay.uid('d'), relay.uid('d'), relay.uid('d')]

    await relay.deliver({ id: anchor, repo: seen })
    await relay.deliver({
      id: edited,
      repo: seen,
      event: 'issues',
      payload: { action: 'edited', issue: { number: 9, updated_at: '2026-10-09T01:02:03Z' }, repository: { full_name: seen } },
    })
    await relay.deliver({ id: pushed, repo: seen })
    await bridge.waitFor(4)
    const live = bridge.frames.slice(2, 4).map((frame) => JSON.parse(frame))

    const replay = relay.connect(session, anchor)
    await replay.waitFor(3)
    const frames = replay.frames.slice(1).map((frame) => JSON.parse(frame) as Record<string, unknown>)
    expect(frames).toEqual([{ ...delivery(edited, seen, 'issues', undefined, { issue: 9, updatedAt: '2026-10-09T01:02:03Z' }), event: 'issues', state: { action: 'edited', issue: { number: 9, updated_at: '2026-10-09T01:02:03Z' } } }, delivery(pushed, seen)])
    expect(frames).toEqual(live)
    expect(['issue' in (frames[1] ?? {}), 'updatedAt' in (frames[1] ?? {})]).toEqual([false, false])
  })

  it('answers 202 to a signed delivery with no repository and does not log it', async () => {
    const org = relay.uid('org')
    const alice = relay.github.addAccount(relay.uid('alice'), [[`${org}/seen`]])
    const { session, bridge } = await bridgeFor(alice)
    const zen = relay.uid('zen')

    expect((await relay.deliver({ id: zen, repo: null, event: 'ping' })).status).toBe(202)
    const tail = relay.uid('d')
    await relay.deliver({ id: tail, repo: `${org}/seen` })
    await bridge.waitFor(2)
    expect(bridge.frames).toHaveLength(2)

    const probe = relay.connect(session, zen)
    expect(await probe.waitFor(1)).toEqual([ready([`${org}/seen`], false, tail)])
  })

  // #1345: a repo that moved to an org the App is not installed on is covered by no bridge; the relay answered 202 and said nothing.
  it('logs one line naming a repo no connected bridge may see, still answers 202, and logs a second delivery for it no more', async () => {
    const org = relay.uid('org')
    const [seen, moved, other] = [`${org}/seen`, `${org}/moved`, `${org}/other`]
    const alice = relay.github.addAccount(relay.uid('alice'), [[seen]])
    const { bridge } = await bridgeFor(alice)
    const mark = relay.logs.length

    expect((await relay.deliver({ id: relay.uid('d'), repo: moved })).status).toBe(202)
    const line = await relay.waitForLog(new RegExp(`no bridge covers ${moved}`), mark)
    expect(line).toContain('delivery')
    expect((await relay.deliver({ id: relay.uid('d'), repo: moved })).status).toBe(202)
    expect((await relay.deliver({ id: relay.uid('d'), repo: other })).status).toBe(202)
    await relay.waitForLog(new RegExp(`no bridge covers ${other}`), mark)

    expect(relay.logs.slice(mark).filter((entry) => entry.includes(`no bridge covers ${moved}`))).toHaveLength(1)
    expect(bridge.frames).toHaveLength(1)
  })

  it('logs nothing about coverage for a delivery that reaches a bridge', async () => {
    const org = relay.uid('org')
    const seen = `${org}/seen`
    const alice = relay.github.addAccount(relay.uid('alice'), [[seen]])
    const { bridge } = await bridgeFor(alice)
    const mark = relay.logs.length

    expect((await relay.deliver({ id: relay.uid('d'), repo: seen })).status).toBe(202)
    await bridge.waitFor(2)

    expect(relay.logs.slice(mark).filter((entry) => entry.includes('no bridge covers'))).toEqual([])
  })

  it('logs nothing about coverage while no bridge is connected, because a reconnecting bridge replays the delivery', async () => {
    const org = relay.uid('org')
    const mark = relay.logs.length

    expect((await relay.deliver({ id: relay.uid('d'), repo: `${org}/asleep` })).status).toBe(202)
    // The relay answers 202 after the append and fanOut, so a log line would already be in the buffer.
    await new Promise((resolve) => setTimeout(resolve, 100))

    expect(relay.logs.slice(mark).filter((entry) => entry.includes('no bridge covers'))).toEqual([])
  })
})

describe('repo set changes', () => {
  it.each(['installation_repositories', 'installation'])(
    'closes every socket with 4000 on a %s delivery, and a reconnect then gets no frames for the repo the user lost',
    async (event) => {
      const org = relay.uid('org')
      const [kept, lost] = [`${org}/kept`, `${org}/lost`]
      const alice = relay.github.addAccount(relay.uid('alice'), [[kept], [lost]])
      const bob = relay.github.addAccount(relay.uid('bob'), [[kept]])
      const [sessionA, sessionB] = [(await relay.signIn(alice.token)).session, (await relay.signIn(bob.token)).session]
      const [a, b] = [relay.connectRaw(sessionA), relay.connectRaw(sessionB)]
      await Promise.all([a.ready, b.ready])
      const [before, after] = [relay.uid('d'), relay.uid('d')]
      await relay.deliver({ id: before, repo: lost })

      relay.github.removeInstallation(alice.id, alice.installations[1]?.id ?? 0)
      const response = await relay.deliver({
        id: relay.uid('change'),
        repo: null,
        event,
        payload: { action: 'removed', installation: { id: alice.installations[1]?.id } },
      })
      expect(response.status).toBe(202)
      expect(await a.closeCode).toBe(4000)
      expect(await b.closeCode).toBe(4000)

      const again = relay.connect(sessionA, before)
      expect(await again.waitFor(1)).toEqual([ready([kept], true, before)])
      await relay.deliver({ id: after, repo: lost })
      const tail = relay.uid('d')
      await relay.deliver({ id: tail, repo: kept })
      expect(await again.waitFor(2)).toEqual([ready([kept], true, before), delivery(tail, kept)])
      expect(again.frames).toHaveLength(2)
    },
  )

  it('keeps delivering to the other sockets, and still answers 202, when a send fails on a socket that is already closing', async () => {
    const org = relay.uid('org')
    const seen = `${org}/seen`
    const alice = relay.github.addAccount(relay.uid('alice'), [[seen]])
    const { session } = await relay.signIn(alice.token)
    const closing = relay.connectRaw(session, undefined, { echoClose: false })
    await closing.ready
    await relay.deliver({ id: relay.uid('change'), repo: null, event: 'installation', payload: { action: 'created' } })
    expect(await closing.closeCode).toBe(4000)

    const live = relay.connect(session)
    await live.waitFor(1)
    const mark = relay.logs.length
    const [previous, id] = [relay.head, relay.uid('d')]
    expect((await relay.deliver({ id, repo: seen })).status).toBe(202)
    expect(await live.waitFor(2)).toEqual([ready([seen], false, previous), delivery(id, seen)])
    await relay.waitForLog(/send failed/, mark)
  })

  it('closes every socket with 4000 when the hourly alarm fires, and schedules the next alarm when a bridge reconnects', async () => {
    const fresh = await startRelay({ resyncIntervalMs: 500 })
    try {
      const alice = fresh.github.addAccount(fresh.uid('alice'), [['acme/api']])
      const { session } = await fresh.signIn(alice.token)

      const first = fresh.connectRaw(session)
      await first.ready
      expect(await first.closeCode).toBe(4000)

      const second = fresh.connectRaw(session)
      await second.ready
      expect(await second.closeCode).toBe(4000)
    } finally {
      await fresh.stop()
    }
  }, 30_000)
})

describe('a session whose GitHub user token expired', () => {
  // The bridge holds the single-use refresh token (#138); a relay that refreshed too would rotate it and break the bridge's own chain.
  it('closes the socket with 4401 on a GitHub 401 and never calls the token endpoint, even when it signed in with a refresh token', async () => {
    const alice = relay.github.addAccount(relay.uid('alice'), [['acme/api']])
    const { session } = await relay.signIn(alice.token, relay.uid('ghr'))
    relay.github.expire(alice.token)
    const mark = relay.github.calls.length

    const bridge = relay.connect(session)
    expect((await bridge.closed).code).toBe(4401)
    expect(bridge.frames).toEqual([])
    expect(relay.github.calls.slice(mark).some((call) => call.path === '/login/oauth/access_token')).toBe(false)
  })

  it('closes the socket with 4401 without calling GitHub for a refresh when the session holds no refresh token', async () => {
    const alice = relay.github.addAccount(relay.uid('alice'), [['acme/api']])
    const { session } = await relay.signIn(alice.token)
    relay.github.expire(alice.token)
    const mark = relay.github.calls.length

    const bridge = relay.connect(session)
    expect((await bridge.closed).code).toBe(4401)
    expect(relay.github.calls.slice(mark).some((call) => call.path === '/login/oauth/access_token')).toBe(false)
  })
})

describe('heartbeat', () => {
  it('answers the text frame ping with pong', async () => {
    const alice = relay.github.addAccount(relay.uid('alice'), [['acme/api']])
    const { bridge } = await bridgeFor(alice)
    bridge.send('ping')
    expect((await bridge.waitFor(2))[1]).toBe('pong')
  })
})

describe('delivery log storage', () => {
  it('prunes deliveries by received_at through an index, not a scan of every row', () => {
    const db = new DatabaseSync(':memory:')
    for (const statement of SCHEMA) db.exec(statement)
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${PRUNE_DELIVERIES}`).all(0)
    const steps = plan.map((row) => String(row['detail']))
    expect(steps).toEqual([expect.stringMatching(/^SEARCH deliveries USING (COVERING )?INDEX \w+ \(received_at</)])
    db.close()
  })

  it('claims a repo for a coverage line once per hour: a second claim inside the hour writes nothing, one after it writes a row', () => {
    const db = new DatabaseSync(':memory:')
    for (const statement of SCHEMA) db.exec(statement)
    const hour = 60 * 60 * 1000
    const claim = (repo: string, now: number) => {
      db.prepare(PRUNE_UNCOVERED).run(now - hour)
      return db.prepare(CLAIM_UNCOVERED).run(repo, now).changes
    }
    expect(claim('o/moved', 1_000)).toBe(1)
    expect(claim('o/moved', 1_000 + hour - 1)).toBe(0)
    expect(claim('o/other', 1_000 + hour - 1)).toBe(1)
    expect(claim('o/moved', 1_000 + hour)).toBe(1)
    db.close()
  })

  it('adds the pr column to a deliveries table created before it existed, once', () => {
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE deliveries (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, repo TEXT, event TEXT, received_at INTEGER)')
    db.exec("INSERT INTO deliveries (id, repo, event, received_at) VALUES ('old', 'acme/api', 'push', 1)")
    expect(db.prepare(HAS_PR_COLUMN).all()).toHaveLength(0)
    db.exec(ADD_PR_COLUMN)
    expect(db.prepare(HAS_PR_COLUMN).all()).toHaveLength(1)
    expect(db.prepare('SELECT id, pr FROM deliveries').all()).toEqual([{ id: 'old', pr: null }])
    db.close()
  })

  it('adds the issue and updated_at columns to a deliveries table created before them, once, and old rows replay with null in both', () => {
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE deliveries (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, repo TEXT, event TEXT, received_at INTEGER, pr INTEGER)')
    db.exec("INSERT INTO deliveries (id, repo, event, received_at) VALUES ('old', 'acme/api', 'issues', 1)")
    expect(db.prepare(HAS_ISSUE_COLUMN).all()).toHaveLength(0)
    expect(db.prepare(HAS_UPDATED_AT_COLUMN).all()).toHaveLength(0)
    db.exec(ADD_ISSUE_COLUMN)
    db.exec(ADD_UPDATED_AT_COLUMN)
    expect(db.prepare(HAS_ISSUE_COLUMN).all()).toHaveLength(1)
    expect(db.prepare(HAS_UPDATED_AT_COLUMN).all()).toHaveLength(1)
    expect(db.prepare('SELECT id, issue, updated_at FROM deliveries').all()).toEqual([{ id: 'old', issue: null, updated_at: null }])
    db.close()
  })

  it('adds the state column to a deliveries table created before it, once, and old rows replay with no state', () => {
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE deliveries (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, repo TEXT, event TEXT, received_at INTEGER, pr INTEGER, issue INTEGER, updated_at TEXT)')
    db.exec("INSERT INTO deliveries (id, repo, event, received_at) VALUES ('old', 'acme/api', 'issues', 1)")
    expect(db.prepare(HAS_STATE_COLUMN).all()).toHaveLength(0)
    db.exec(ADD_STATE_COLUMN)
    expect(db.prepare(HAS_STATE_COLUMN).all()).toHaveLength(1)
    expect(db.prepare('SELECT id, state FROM deliveries').all()).toEqual([{ id: 'old', state: null }])
    db.close()
  })

  it('adds the sender column to a deliveries table created before it, once, and old rows replay with no sender', () => {
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE deliveries (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, repo TEXT, event TEXT, received_at INTEGER, pr INTEGER, issue INTEGER, updated_at TEXT, state TEXT)')
    db.exec("INSERT INTO deliveries (id, repo, event, received_at) VALUES ('old', 'acme/api', 'issues', 1)")
    expect(db.prepare(HAS_SENDER_COLUMN).all()).toHaveLength(0)
    db.exec(ADD_SENDER_COLUMN)
    expect(db.prepare(HAS_SENDER_COLUMN).all()).toHaveLength(1)
    expect(db.prepare('SELECT id, sender FROM deliveries').all()).toEqual([{ id: 'old', sender: null }])
    db.close()
  })

  it('replays a delivery logged before the issue and updated_at columns as a frame without issue or updatedAt', () => {
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE deliveries (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, repo TEXT, event TEXT, received_at INTEGER, pr INTEGER)')
    db.exec("INSERT INTO deliveries (id, repo, event, received_at) VALUES ('before-upgrade', 'acme/api', 'issues', 1)")
    db.exec(ADD_ISSUE_COLUMN)
    db.exec(ADD_UPDATED_AT_COLUMN)
    db.exec(ADD_STATE_COLUMN)
    db.exec(ADD_SENDER_COLUMN)
    db.exec("INSERT INTO deliveries (id, repo, event, received_at, issue, updated_at) VALUES ('after-upgrade', 'acme/api', 'issues', 2, 9, '2026-10-09T01:02:03Z')")

    const frames = db.prepare(SELECT_DELIVERIES_AFTER).all(0).map((row) => JSON.parse(deliveryFrame(row as unknown as LoggedDelivery)) as Record<string, unknown>)
    expect(frames).toEqual([
      { type: 'delivery', id: 'before-upgrade', repo: 'acme/api', event: 'issues' },
      { type: 'delivery', id: 'after-upgrade', repo: 'acme/api', event: 'issues', issue: 9, updatedAt: '2026-10-09T01:02:03Z' },
    ])
    expect(['issue' in (frames[0] ?? {}), 'updatedAt' in (frames[0] ?? {})]).toEqual([false, false])
    db.close()
  })
})
