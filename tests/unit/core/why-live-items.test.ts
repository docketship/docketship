// docketship#3486: `whyLiveInput` builds the card's epics and items from `GET /api/order/<repo>` and the hub's rows. The rows below carry the facts of 2026-11-13: #3452 blocked on #3448, whose PR #3462 is red.
import { describe, expect, it } from 'vitest'
import { OWNER_WAIT } from '../../../src/core/model.js'
import { whyLive } from '../../../src/core/why-live.js'
import { epicName, whyLiveInput, type WhyOrder, type WhyRow } from '../../../src/core/why-live-items.js'

const R = 'docketship/docketship'
const order = (stories: WhyOrder['stories'], storyRefs: string[]): WhyOrder => ({
  order: { repo: R, version: 1, epics: [{ epic: `${R}#3312`, stories: storyRefs }] },
  epics: { [`${R}#3312`]: { number: 3312, title: 'EPIC: Runway: the pool is visible' } },
  stories,
})
const story = (n: number, title: string, blockedBy: string[], state: WhyOrder['stories'][string]['state']): [string, WhyOrder['stories'][string]] => [`${R}#${n}`, { number: n, title, blockedBy, state }]
const idle = (facts: object): WhyRow['state'] => ({ kind: 'idle', t3: 'ok', facts }) as WhyRow['state']

describe('whyLiveInput', () => {
  it('reads a PR held only by a blocker as moving, not as waiting on a review (docketship#4773)', () => {
    const o = order(Object.fromEntries([story(3448, 'Runway accounts', [], 'in-review')]), [`${R}#3448`])
    const rows: WhyRow[] = [
      { key: `story:${R}#3448`, state: idle({ kind: 'in-review', prs: [{ repo: R, number: 3462, url: 'u' }] }) },
      { key: `pr:${R}#3462`, state: idle({ kind: 'needs-review', holds: [`blocked by ${R}#3440`] }) },
    ]
    const { epics, items } = whyLiveInput([o], rows)
    const [line] = whyLive(epics, items)
    expect(line).toMatchObject({ sentence: `The PR waits for ${R}#3440 to close.`, tone: 'moving' })
  })

  it('walks #3452 to PR #3462 and reads the red PR from its row', () => {
    const o = order(Object.fromEntries([story(3452, 'Runway card', [`${R}#3448`], 'blocked'), story(3448, 'Runway accounts', [], 'in-review')]), [`${R}#3452`, `${R}#3448`])
    const rows: WhyRow[] = [
      { key: `story:${R}#3452`, state: idle({ kind: 'blocked', refs: [`${R}#3448`] }) },
      { key: `story:${R}#3448`, state: idle({ kind: 'in-review', prs: [{ repo: R, number: 3462, url: 'u' }] }) },
      { key: `pr:${R}#3462`, state: idle({ kind: 'red', why: ['checks', 'conflict'] }) },
    ]
    const { epics, items } = whyLiveInput([o], rows)
    expect(epics).toEqual([{ ref: `${R}#3312`, name: 'Runway', stories: [`${R}#3452`, `${R}#3448`] }])
    const [line] = whyLive(epics, items)
    expect(line).toMatchObject({ ref: `${R}#3452`, chain: 'waits on #3448 → PR #3462', sentence: 'CI red. Also conflicts with its base.', tone: 'stuck', button: { op: 'fix' } })
  })

  // docketship#5261: the hub keys a PR row by the repo's own case (`pr:Acme/App#2126`), while `/api/order/<repo>` lowercases the epic's repo.
  // A target built from the lowercased ref pressed `pr:acme/app#2126`, which the hub answered with `No row`, so Retry CI and Fix conflict did nothing.
  it('keeps the hub row\'s key case in a red PR\'s target, and its short label', () => {
    const repo = 'Acme/App'
    const lower = repo.toLowerCase()
    const o: WhyOrder = {
      order: { repo: lower, version: 1, epics: [{ epic: `${lower}#5023`, stories: [`${lower}#5100`] }] },
      epics: { [`${lower}#5023`]: { number: 5023, title: 'EPIC: Picker home' } },
      stories: { [`${lower}#5100`]: { number: 5100, title: 'Stalled presses reach the row', blockedBy: [], state: 'in-review' } },
    }
    const rows: WhyRow[] = [
      { key: `story:${repo}#5100`, state: idle({ kind: 'in-review', prs: [{ repo, number: 2126, url: 'u' }] }) },
      { key: `pr:${repo}#2126`, state: idle({ kind: 'red', why: ['checks'], failing: [{ name: 'comment-present', line: null }] }) },
    ]
    const { epics, items } = whyLiveInput([o], rows)
    const [line] = whyLive(epics, items)
    expect(line?.targets).toEqual([`pr:${repo}#2126`, `story:${lower}#5100`])
    expect(line?.pr).toBe('PR #2126')
    expect(line?.sentence).toContain('comment-present')
  })

  it('reads a PR the merge queue removed as a red check named merge queue (docketship#3983)', () => {
    const o = order(Object.fromEntries([story(3448, 'Runway accounts', [], 'in-review')]), [`${R}#3448`])
    const rows: WhyRow[] = [
      { key: `story:${R}#3448`, state: idle({ kind: 'in-review', prs: [{ repo: R, number: 3462, url: 'u' }] }) },
      { key: `pr:${R}#3462`, state: idle({ kind: 'red', why: ['queue-ejected'] }) },
    ]
    const { items } = whyLiveInput([o], rows)
    expect(items.find((i) => i.ref === `${R}#3448`)?.facts).toEqual({ kind: 'red', checks: [{ name: 'merge queue', line: 'removed from the merge queue' }], conflict: null })
  })

  it('reads a PR a failed batch run blamed as a red check named merge batch (docketship#4085)', () => {
    const o = order(Object.fromEntries([story(3448, 'Runway accounts', [], 'in-review')]), [`${R}#3448`])
    const rows: WhyRow[] = [
      { key: `story:${R}#3448`, state: idle({ kind: 'in-review', prs: [{ repo: R, number: 3462, url: 'u' }] }) },
      { key: `pr:${R}#3462`, state: idle({ kind: 'red', why: ['batch-failed'] }) },
    ]
    const { items } = whyLiveInput([o], rows)
    expect(items.find((i) => i.ref === `${R}#3448`)?.facts).toEqual({ kind: 'red', checks: [{ name: 'merge batch', line: 'failed the batch run' }], conflict: null })
  })

  it('names the failing check, its first output line and the conflict base from the red PR row', () => {
    const o = order(Object.fromEntries([story(3452, 'Runway card', [`${R}#3448`], 'blocked'), story(3448, 'Runway accounts', [], 'in-review')]), [`${R}#3452`, `${R}#3448`])
    const rows: WhyRow[] = [
      { key: `story:${R}#3452`, state: idle({ kind: 'blocked', refs: [`${R}#3448`] }) },
      { key: `story:${R}#3448`, state: idle({ kind: 'in-review', prs: [{ repo: R, number: 3462, url: 'u' }] }) },
      { key: `pr:${R}#3462`, state: idle({ kind: 'red', why: ['checks', 'conflict'], failing: [{ name: 'docketship/done-when', line: 'GET: command not found' }], base: 'develop' }) },
    ]
    const { epics, items } = whyLiveInput([o], rows)
    expect(items.find((i) => i.ref === `${R}#3448`)?.facts).toEqual({ kind: 'red', checks: [{ name: 'docketship/done-when', line: 'GET: command not found' }], conflict: { base: 'develop' } })
    const [line] = whyLive(epics, items)
    expect(line?.sentence).toContain('GET: command not found')
    expect(line?.sentence).toContain('develop')
    expect(line?.sentence).not.toContain('its base')
  })

  // 2026-12-13: three red PRs on the owner's live board had a thread on them: one thread working, one ended and waiting on the owner, one ended with the hub nudging it.
  // The Stalled panel read the red facts alone: it showed CI RED and a Retry CI that the busy row refuses ("Retry CI is not available on PR ... right now").
  describe('a red PR a thread is on', () => {
    const red = { kind: 'red', why: ['checks'], failing: [{ name: 'moscow-review', line: null }] }
    const lineFor = (prState: object) => {
      const o = order(Object.fromEntries([story(2610, 'Partners and sharing', [], 'in-review')]), [`${R}#2610`])
      const rows: WhyRow[] = [
        { key: `story:${R}#2610`, state: idle({ kind: 'in-review', prs: [{ repo: R, number: 3802, url: 'u' }] }) },
        { key: `pr:${R}#3802`, state: prState as WhyRow['state'] },
      ]
      const { epics, items } = whyLiveInput([o], rows)
      return whyLive(epics, items)[0]
    }
    const thread = { threadId: 't1' }

    it('reads a working thread as moving: the thread is fixing the PR, so nothing is stalled', () => {
      expect(lineFor({ kind: 'busy', work: { kind: 'working', thread, lastActivityAt: '2026-12-13T21:33:28Z' }, facts: red })).toMatchObject({ tone: 'moving', cause: null })
    })

    it('reads an ended thread the hub nudges (a silent ending) as moving', () => {
      expect(lineFor({ kind: 'busy', work: { kind: 'ended', thread, ending: { kind: 'silent' }, draining: false }, facts: red })).toMatchObject({ tone: 'moving', cause: null })
    })

    it('reads an ended thread that waits on the owner as the owner\'s question, with its text', () => {
      const ending = { kind: 'waiting-on', pr: null, text: 'Approve the comment text for PR #3802?', wait: { kind: OWNER_WAIT } }
      expect(lineFor({ kind: 'busy', work: { kind: 'ended', thread, ending, draining: false }, facts: red })).toMatchObject({ tone: 'you', sentence: expect.stringContaining('Approve the comment text'), cause: null })
    })

    it('reads a thread that asks the owner as the owner\'s question', () => {
      expect(lineFor({ kind: 'busy', work: { kind: 'asking', thread, question: 'Retry or rebase?' }, facts: red })).toMatchObject({ tone: 'you', sentence: expect.stringContaining('Retry or rebase?') })
    })

    it('keeps a red PR stalled when its thread errored: nothing is working on it', () => {
      const work = { kind: 'ended', thread, ending: { kind: 'errored', status: 'failed' }, draining: false }
      // The fixture's only failing check is moscow-review, which a review clears, so the cause is `review` rather than `ci-red`.
      expect(lineFor({ kind: 'busy', work, facts: red })).toMatchObject({ tone: 'stuck', cause: 'review' })
    })
  })

  it('reads a merge refusal hold on a PR as a spent merge', () => {
    const o = order(Object.fromEntries([story(3461, 'options press real actions', [], 'in-review')]), [`${R}#3461`])
    const rows: WhyRow[] = [
      { key: `story:${R}#3461`, state: idle({ kind: 'in-review', prs: [{ repo: R, number: 3455, url: 'u' }] }) },
      { key: `pr:${R}#3455`, state: idle({ kind: 'needs-review', holds: ['merge refused: Done-when item 1 has not passed'] }) },
    ]
    const { epics, items } = whyLiveInput([o], rows)
    expect(whyLive(epics, items)[0]).toMatchObject({ pr: 'PR #3455', sentence: 'The hub stopped retrying the merge: Done-when item 1 has not passed.', button: { op: 'merge-now' } })
  })

  it('reads a held story, a needs-owner story and a working thread', () => {
    const stories = Object.fromEntries([story(1, 'held', [], 'blocked'), story(2, 'asks', [], 'needs-you'), story(3, 'builds', [], 'running')])
    const rows: WhyRow[] = [
      { key: `story:${R}#1`, state: idle({ kind: 'held', why: { code: 'marker', text: 'waiting on the partner' } }) },
      { key: `story:${R}#2`, state: idle({ kind: 'needs-owner', need: 'answer', detail: 'Which cap? Both work.' }) },
      { key: `story:${R}#3`, state: { kind: 'busy', work: { kind: 'working' }, facts: { kind: 'ready' } } as WhyRow['state'] },
    ]
    const make = (n: number): ReturnType<typeof whyLive>[number] | undefined => {
      const { epics, items } = whyLiveInput([{ ...order(stories, [`${R}#${n}`]) }], rows)
      return whyLive(epics, items)[0]
    }
    expect(make(1)).toMatchObject({ sentence: 'On hold: waiting on the partner.', tone: 'you' })
    expect(make(2)).toMatchObject({ sentence: 'Open question: Which cap?', tone: 'you' })
    expect(make(3)).toMatchObject({ tone: 'moving', button: null })
  })

  it('reads the actor and time of an on-hold label hold (docketship#3490)', () => {
    const stories = Object.fromEntries([story(1, 'held by alex', [], 'blocked'), story(2, 'held by a deleted account', [], 'blocked'), story(3, 'held, no label event', [], 'blocked')])
    const rows: WhyRow[] = [
      { key: `story:${R}#1`, state: idle({ kind: 'held', why: { code: 'on-hold-label', by: 'alex', at: '2026-11-13T03:00:00Z' } }) },
      { key: `story:${R}#2`, state: idle({ kind: 'held', why: { code: 'on-hold-label', by: null, at: '2026-11-13T03:00:00Z' } }) },
      { key: `story:${R}#3`, state: idle({ kind: 'held', why: { code: 'on-hold-label' } }) },
    ]
    const sentence = (n: number): string | undefined => {
      const { epics, items } = whyLiveInput([order(stories, [`${R}#${n}`])], rows)
      return whyLive(epics, items)[0]?.sentence
    }
    expect(sentence(1)).toBe('On hold by alex since 13 Nov.')
    expect(sentence(2)).toBe('On hold since 13 Nov.')
    expect(sentence(3)).toBe('On hold: on-hold label.')
  })

  // docketship#3494: a marker hold carries the status comment's actor and time, and its reason follows them.
  it('reads the actor, time and reason of a marker hold (docketship#3494)', () => {
    const stories = Object.fromEntries([story(1, 'held by a marker', [], 'blocked'), story(2, 'held by a marker, no stamp', [], 'blocked')])
    const rows: WhyRow[] = [
      { key: `story:${R}#1`, state: idle({ kind: 'held', why: { code: 'marker', text: 'waiting on legal', by: 'alex', at: '2026-11-13T03:00:00Z' } }) },
      { key: `story:${R}#2`, state: idle({ kind: 'held', why: { code: 'marker', text: 'waiting on legal' } }) },
    ]
    const sentence = (n: number): string | undefined => {
      const { epics, items } = whyLiveInput([order(stories, [`${R}#${n}`])], rows)
      return whyLive(epics, items)[0]?.sentence
    }
    expect(sentence(1)).toBe('On hold by alex since 13 Nov: waiting on legal.')
    expect(sentence(2)).toBe('On hold: waiting on legal.')
  })

  it('reads the sha and tries of a spent merge (docketship#3490)', () => {
    const o = order(Object.fromEntries([story(3461, 'options press real actions', [], 'in-review')]), [`${R}#3461`])
    const refusal = 'merge refused: o/r#3455 has checks failing'
    const read = (facts: object): string | undefined => {
      const rows: WhyRow[] = [
        { key: `story:${R}#3461`, state: idle({ kind: 'in-review', prs: [{ repo: R, number: 3455, url: 'u' }] }) },
        { key: `pr:${R}#3455`, state: idle(facts) },
      ]
      const { epics, items } = whyLiveInput([o], rows)
      return whyLive(epics, items)[0]?.sentence
    }
    expect(read({ kind: 'needs-review', holds: [refusal], refusal: { sha: '2d0155c80aa', tries: 3 } })).toBe('The hub stopped retrying the merge at 2d0155c after 3 tries: o/r#3455 has checks failing.')
    expect(read({ kind: 'needs-review', holds: [refusal], refusal: { sha: 'e8ab45f6a00', tries: 1 } })).toBe('The hub stopped retrying the merge at e8ab45f after 1 try: o/r#3455 has checks failing.')
  })

  it('reads a PR waiting on checks and a PR waiting on review', () => {
    const stories = Object.fromEntries([story(1, 'a', [], 'in-review'), story(2, 'b', [], 'in-review')])
    const rows: WhyRow[] = [
      { key: `story:${R}#1`, state: idle({ kind: 'in-review', prs: [{ repo: R, number: 10, url: 'u' }] }) },
      { key: `pr:${R}#10`, state: idle({ kind: 'checking' }) },
      { key: `story:${R}#2`, state: idle({ kind: 'in-review', prs: [{ repo: R, number: 11, url: 'u' }] }) },
      { key: `pr:${R}#11`, state: idle({ kind: 'needs-review', holds: ['touches a held path'] }) },
    ]
    const one = (n: number): ReturnType<typeof whyLive>[number] | undefined => {
      const { epics, items } = whyLiveInput([order(stories, [`${R}#${n}`])], rows)
      return whyLive(epics, items)[0]
    }
    expect(one(1)).toMatchObject({ tone: 'moving', sentence: 'Checks are running.' })
    expect(one(2)).toMatchObject({ tone: 'you', sentence: 'Waiting on your review: touches a held path.', button: { op: 'review' } })
  })

  it('matches row keys by lowercase ref and skips a story with no row', () => {
    const o = order(Object.fromEntries([story(1, 'a', [], 'ready')]), [`${R}#1`])
    const { epics, items } = whyLiveInput([o], [])
    expect(whyLive(epics, items)).toEqual([])
  })
})

describe('epicName', () => {
  it('takes the short name between "EPIC:" and the next colon', () => {
    expect(epicName('EPIC: Runway: the pool is visible')).toBe('Runway')
    expect(epicName('EPIC: Home')).toBe('Home')
    expect(epicName('Runway accounts')).toBe('Runway accounts')
  })
})
