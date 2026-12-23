import fs from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { runEpicVerify, type EpicVerifyIo } from '../../src/cli/commands/epic-verify-cli.js'
import { runFixClear, type FixClearIo } from '../../src/cli/commands/fix-clear-cli.js'
import { FakeIssuesGithub } from '../helpers/fake-issues-gh.js'
import { tmpDir } from '../helpers/tmp.js'

// docketship#2885: the loop reads the hub's Fix rows itself, so epic #1602's clear-day condition needs no James comment.

const NOW = new Date('2026-11-10T15:00:00.000Z')

type Why = 'checks' | 'stale-status' | 'conflict' | 'changes-requested'

function prRow(number: number, why: Why[], extra: { stackedOn?: number; section?: string; need?: string; repo?: string } = {}) {
  return {
    key: `pr:o/r#${number}`,
    kind: 'pr',
    repo: extra.repo ?? 'o/r',
    state: { facts: { kind: 'red', why, ...(extra.stackedOn === undefined ? {} : { stackedOn: extra.stackedOn }) } },
    presentation: { section: extra.section ?? 'needs-you', need: extra.need ?? 'fix' },
  }
}

/** A hub that serves `rows` in pages of `pageSize` and records every URL it is asked for. */
function fakeHub(rows: unknown[], pageSize = 1000) {
  const urls: string[] = []
  const auth: Array<string | null> = []
  const serve = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    urls.push(url.pathname + url.search)
    auth.push(new Headers(init?.headers).get('authorization'))
    if (url.pathname !== '/api/rows') return new Response('{}', { status: 404 })
    const skip = Number(url.searchParams.get('$skip') ?? '0')
    const limit = Math.min(Number(url.searchParams.get('$limit') ?? pageSize), pageSize)
    return Response.json({ total: rows.length, data: rows.slice(skip, skip + limit) })
  }) as typeof fetch
  return { fetch: serve, urls, auth }
}

function mergesGh(count: number) {
  const calls: string[][] = []
  const gh: FixClearIo['gh'] = {
    runSync: (args) => {
      calls.push([...args])
      return { stdout: JSON.stringify(Array.from({ length: count }, (_, i) => ({ number: i + 1 }))), stderr: '' }
    },
  }
  return { gh, calls }
}

function setup(rows: unknown[], merges: number, pageSize?: number) {
  const hub = fakeHub(rows, pageSize)
  const { gh, calls } = mergesGh(merges)
  const out: string[] = []
  const err: string[] = []
  const io: FixClearIo = { fetch: hub.fetch, gh, out: (t) => void out.push(t), err: (t) => void err.push(t), now: () => NOW, hub: { url: 'http://hub.test', token: 'tok' } }
  return { io, hub, calls, out: () => out.join(''), err: () => err.join('') }
}

describe('fix-clear', () => {
  it('exits 1 and names each Fix row whose only reasons are a conflict or a red check, on a 20-merge day', async () => {
    const s = setup([prRow(1, ['conflict']), prRow(2, ['checks']), prRow(3, ['checks', 'conflict']), prRow(4, ['changes-requested'])], 21)
    expect(await runFixClear(['o/r'], s.io)).toBe(1)
    expect(s.out()).toContain('develop merges on 2026-11-10 (UTC): 21')
    expect(s.out()).toContain('o/r#1: conflict')
    expect(s.out()).toContain('o/r#2: checks')
    expect(s.out()).toContain('o/r#3: checks, conflict')
    expect(s.out()).not.toContain('o/r#4')
    expect(s.out()).toContain('fix-clear: not clear')
    expect(s.hub.auth.every((a) => a === 'Bearer tok')).toBe(true)
  })

  it('exits 0 when no Fix row is one a Fix thread can clear', async () => {
    const s = setup(
      [
        prRow(1, ['changes-requested']),
        prRow(2, ['stale-status']),
        prRow(3, ['checks'], { stackedOn: 9 }),
        prRow(4, ['checks'], { section: 'waiting', need: undefined }),
        { key: 'story:o/r#5', kind: 'story', repo: 'o/r', state: { facts: { kind: 'ready' } }, presentation: { section: 'needs-you', need: 'answer' } },
      ],
      25,
    )
    expect(await runFixClear(['o/r'], s.io)).toBe(0)
    expect(s.out()).toContain('fix-clear: clear on a 25-merge day')
  })

  // docketship#3260: a red row whose Fix a person or the launch cap gates is not one a Fix thread can clear, so the Fix section may hold it.
  it('stops counting a red row whose Fix ended on a merge hold, waits on a held or blocked story, or spent its launch cap', async () => {
    const held = [
      { ...prRow(1, ['checks']), fixNote: 'Fix ended WAITING ON james: press Merge on PR #1 (merge hold: migration)' },
      { ...prRow(2, ['conflict']), fixNote: 'story #40 held' },
      { ...prRow(3, ['checks']), fixNote: 'story #41 blocked' },
      { ...prRow(4, ['checks']), fixNote: 'story #42 needs-decision' },
      { ...prRow(5, ['checks']), fixNote: '3 Fix launches spent' },
      { ...prRow(6, ['conflict']), fixNote: '3 conflict-only Fix launches in a row' },
    ]
    const s = setup(held, 25)
    expect(await runFixClear(['o/r'], s.io)).toBe(0)
    expect(s.out()).toContain('Fix rows a Fix thread can clear: 0')
    expect(s.out()).not.toMatch(/- o\/r#\d/)
    expect(s.out()).toContain('fix-clear: clear on a 25-merge day')
  })

  // docketship#3260: prediction#1913 read `PR #1913 needs-decision` on 2026-11-19 and stayed counted; its own label holds the Fix until a person clears it.
  it('stops counting a red row whose own PR carries a blocking label', async () => {
    const s = setup([{ ...prRow(1, ['checks']), fixNote: 'PR #1 needs-decision' }, { ...prRow(2, ['checks']), fixNote: 'PR #2 standing' }], 25)
    expect(await runFixClear(['o/r'], s.io)).toBe(0)
    expect(s.out()).toContain('Fix rows a Fix thread can clear: 0')
    expect(s.out()).toContain('Fix rows gated on a person or the launch cap, not counted: 2')
  })

  // docketship#3260: prediction#1777, #2241, #2353 and #2362 read `Fix attempts: ...` on 2026-11-20; the escalated Fix ended and `reqts/auto-fix.md` launches no more on that head sha.
  it('stops counting a red row whose first, retry and escalated Fix all ended', async () => {
    const note = 'Fix attempts: Fix settled with no push; Fix relaunched, no push; Fix thread is not listed in T3'
    const s = setup([{ ...prRow(1, ['checks']), fixNote: note }, { ...prRow(2, ['conflict']), fixNote: note }], 25)
    expect(await runFixClear(['o/r'], s.io)).toBe(0)
    expect(s.out()).toContain('Fix rows a Fix thread can clear: 0')
    expect(s.out()).toContain('Fix rows gated on a person or the launch cap, not counted: 2')
  })

  // docketship#4915: a head red on hygiene alone has one automatic Fix; once it ran, automation launches no more, so the row is gated, not one a Fix thread clears.
  it('stops counting a hygiene-only red row whose one automatic Fix ended', async () => {
    const s = setup([{ ...prRow(1, ['checks']), fixNote: 'hygiene still red after its one automatic Fix' }], 25)
    expect(await runFixClear(['o/r'], s.io)).toBe(0)
    expect(s.out()).toContain('Fix rows a Fix thread can clear: 0')
    expect(s.out()).toContain('Fix rows gated on a person or the launch cap, not counted: 1')
  })

  // docketship#4983: prediction#2100 read this note on 2026-11-30. The Fix waits on a person's answers, and `fix-clear` counted the row.
  it('stops counting a red row whose Fix ended waiting on a person', async () => {
    const note = 'Fix ended WAITING ON person: answers to Q1 to Q4 on PR 2100, then a human adds `domain-reviewed` to #2086'
    const s = setup([{ ...prRow(1, ['checks', 'conflict']), fixNote: note }, { ...prRow(2, ['checks']), fixNote: 'Fix ended WAITING ON person' }], 25)
    expect(await runFixClear(['o/r'], s.io)).toBe(0)
    expect(s.out()).toContain('Fix rows a Fix thread can clear: 0')
    expect(s.out()).toContain('Fix rows gated on a person or the launch cap, not counted: 2')
  })

  // docketship#5439: docketship#5420 read `errored` on an Antigravity quota on 2026-12-04 and stayed counted; a Fix thread cannot clear a PR whose provider has no quota left.
  it('stops counting a red row whose last thread stopped on a provider quota', async () => {
    const s = setup([
      { ...prRow(1, ['checks']), fixNote: 'Thread stopped on the Antigravity quota (reset time not reported)' },
      { ...prRow(2, ['checks', 'conflict']), fixNote: 'Thread stopped on the Antigravity quota (resets 2026-12-05T09:00:00.000Z)' },
    ], 25)
    expect(await runFixClear(['o/r'], s.io)).toBe(0)
    expect(s.out()).toContain('Fix rows a Fix thread can clear: 0')
    expect(s.out()).toContain('Fix rows gated on a person or the launch cap, not counted: 2')
  })

  // docketship#5521: 13 red PRs of one repo read `errored` on "Claude could not authenticate" on 2026-12-07 and stayed counted; a Fix thread cannot sign Claude in.
  it('stops counting a red row whose last thread ended on a Claude authentication error', async () => {
    const note = 'Thread stopped: Claude could not sign in (run `claude auth login` on the thread\'s machine)'
    const s = setup([{ ...prRow(1, ['checks']), fixNote: note }, { ...prRow(2, ['conflict']), fixNote: note }], 25)
    expect(await runFixClear(['o/r'], s.io)).toBe(0)
    expect(s.out()).toContain('Fix rows a Fix thread can clear: 0')
    expect(s.out()).toContain('Fix rows gated on a person or the launch cap, not counted: 2')
  })

  // docketship#4984: prediction#3342 and seven more read `failed: not-listed` on a Review launch on 2026-11-30; once the one automatic relaunch of that Review also reads not-listed, automation launches no more, so the row is gated.
  it('stops counting a red row whose Review launch and its one relaunch both read not-listed', async () => {
    const note = 'Review thread is not listed in T3 after its relaunch'
    const s = setup([{ ...prRow(1, ['checks']), fixNote: note }, { ...prRow(2, ['conflict']), fixNote: note }], 25)
    expect(await runFixClear(['o/r'], s.io)).toBe(0)
    expect(s.out()).toContain('Fix rows a Fix thread can clear: 0')
    expect(s.out()).toContain('Fix rows gated on a person or the launch cap, not counted: 2')
  })

  // docketship#329: PhasicAI/prediction#1091 and #3721 read `asking` on 2026-12-22. Each live question quotes the App token 403, which sorts the card into the `fix` lane
  // (src/core/present.ts), and the Fix scan writes no note on a busy row, so `fix-clear` counted both. The row waits on the answer, and no Fix launches on a busy row.
  it('stops counting a red row whose thread is live and asking a question', async () => {
    const asking = (number: number, why: Why[]) => {
      const row = prRow(number, why)
      return { ...row, fixNote: null, state: { ...row.state, kind: 'busy', work: { kind: 'asking', thread: { threadId: `t${number}` }, question: 'Will James post the review? The App token lookup returned 403.' } } }
    }
    const errored = prRow(3, ['checks'])
    const s = setup([asking(1, ['checks', 'conflict']), asking(2, ['checks']), { ...errored, state: { ...errored.state, kind: 'busy', work: { kind: 'ended', ending: { kind: 'errored' } } } }], 25)
    expect(await runFixClear(['o/r'], s.io)).toBe(1)
    expect(s.out()).toContain('Fix rows a Fix thread can clear: 1')
    expect(s.out()).toContain('- o/r#3: checks')
    expect(s.out()).not.toContain('- o/r#1')
    expect(s.out()).not.toContain('- o/r#2')
    expect(s.out()).toContain('Fix rows gated on a person or the launch cap, not counted: 2')
  })

  // docketship#342: docketship/docketship's develop at 7f5528e held a red PR for the 10-minute new-PR wait (`src/launch/autostart.ts`, FIX_NEW_PR_WAIT_MS). The hub launches no Fix on it, and `fix-clear` counted it and exited 1.
  it('stops counting a red row whose Fix note is the new-PR wait, from an older hub (prose) or a newer one (marked)', async () => {
    const prose = 'this PR opened minutes ago; its author thread may not have linked it yet'
    const marked = `${prose} <!-- docketship:fix-note {"kind":"new-pr-wait"} -->`
    const s = setup([{ ...prRow(1, ['checks'], { repo: 'o/other' }), fixNote: prose }, { ...prRow(2, ['checks']), fixNote: marked }], 25)
    expect(await runFixClear(['o/r'], s.io)).toBe(0)
    expect(s.out()).toContain('Fix rows a Fix thread can clear: 0')
    expect(s.out()).toContain('Fix rows gated on a person or the launch cap, not counted: 2')
    expect(s.out()).toContain('fix-clear: clear on a 25-merge day')
  })

  it('counts a red row with no new-PR wait note beside one that has it', async () => {
    const prose = 'this PR opened minutes ago; its author thread may not have linked it yet'
    const s = setup([{ ...prRow(1, ['checks']), fixNote: prose }, prRow(2, ['checks'])], 25)
    expect(await runFixClear(['o/r'], s.io)).toBe(1)
    expect(s.out()).toContain('Fix rows a Fix thread can clear: 1')
    expect(s.out()).toContain('- o/r#2: checks')
  })

  it('still counts a red row with no note, a Fix that ended with no push, or one that never started', async () => {
    const open = [
      prRow(1, ['checks']),
      { ...prRow(2, ['checks']), fixNote: 'Fix settled with no push' },
      { ...prRow(3, ['conflict']), fixNote: 'checks rerun failed to start' },
      { ...prRow(4, ['checks']), fixNote: 'bridge full 3 of 3' },
    ]
    const s = setup(open, 25)
    expect(await runFixClear(['o/r'], s.io)).toBe(1)
    expect(s.out()).toContain('Fix rows a Fix thread can clear: 4')
  })

  it('prints how many rows it left out because a person or the cap gates their Fix', async () => {
    const s = setup([prRow(1, ['checks']), { ...prRow(2, ['checks']), fixNote: '3 Fix launches spent' }, { ...prRow(3, ['checks']), fixNote: 'story #9 held' }], 25)
    expect(await runFixClear(['o/r'], s.io)).toBe(1)
    expect(s.out()).toContain('Fix rows a Fix thread can clear: 1')
    expect(s.out()).toContain('Fix rows gated on a person or the launch cap, not counted: 2')
  })

  it('reads every page of the hub rows', async () => {
    const rows = Array.from({ length: 5 }, (_, i) => prRow(i + 1, ['checks']))
    const s = setup(rows, 30, 2)
    expect(await runFixClear(['o/r'], s.io)).toBe(1)
    expect(s.hub.urls.filter((u) => u.startsWith('/api/rows')).length).toBe(3)
    expect(s.out()).toContain('o/r#5: checks')
  })

  it('exits 0 and says quiet day when fewer than 20 develop merges landed, so the day is not evidence', async () => {
    const s = setup([], 7)
    expect(await runFixClear(['o/r'], s.io)).toBe(0)
    expect(s.out()).toContain('fix-clear: quiet day (7 develop merges, 20 needed)')
  })

  it('counts develop merges since 00:00 UTC of the run day with gh', async () => {
    const s = setup([], 3)
    await runFixClear(['o/r'], s.io)
    expect(s.calls[0]).toEqual(expect.arrayContaining(['pr', 'list', '--repo', 'o/r', '--state', 'merged', '--base', 'develop']))
    expect(s.calls[0]?.join(' ')).toContain('merged:>=2026-11-10')
  })

  it('exits 3 and says why when the hub does not answer, never reading as clear', async () => {
    const s = setup([], 30)
    s.io.fetch = (async () => {
      throw new Error('connect ECONNREFUSED')
    }) as typeof fetch
    expect(await runFixClear(['o/r'], s.io)).toBe(3)
    expect(s.err()).toContain('hub')
    expect(s.out()).not.toContain('fix-clear: clear')
  })

  it('exits 2 with usage when the repo is missing', async () => {
    const s = setup([], 0)
    expect(await runFixClear([], s.io)).toBe(2)
    expect(s.err()).toContain('usage: docketship fix-clear')
  })
})

describe('epic-verify --fix-clear', () => {
  let dir: string
  beforeEach(() => void (dir = tmpDir('fix-clear-verify-')))
  const DAY_ITEM = '- [ ] `James:` on a day with 20 or more develop merges, the Fix section holds no row whose only reason is a conflict or a red check that a Fix thread can clear: no James record'
  function evidence(text: string): string {
    const file = path.join(dir, 'evidence.md')
    fs.writeFileSync(file, text)
    return file
  }
  function verifyIo(fixClear: EpicVerifyIo['fixClear']) {
    const github = new FakeIssuesGithub()
    github.add({ repo: 'o/r', number: 7, state: 'open', stateReason: null, body: '## Done when\n- x\n' })
    const io: EpicVerifyIo = { gh: github.gh, out: () => {}, err: () => {}, now: () => NOW, ...(fixClear === undefined ? {} : { fixClear }) }
    return { io, calls: github.calls }
  }

  it('a clear 25-merge day replaces the James: day line with a checked cmd: line and closes the epic', () => {
    const text = `- [x] the rule is in VISION.md: PR #1\n${DAY_ITEM}\n`
    const v = verifyIo({ code: 0, output: 'develop merges on 2026-11-10 (UTC): 25\nfix-clear: clear on a 25-merge day\n' })
    expect(runEpicVerify(['o/r', '7', '--evidence', evidence(text), '--fix-clear', 'o/r'], v.io)).toBe(0)
    const posted = v.calls[0]?.[6] ?? ''
    expect(posted).toContain('- [x] `cmd:` docketship fix-clear o/r')
    expect(posted).toContain('fix-clear: clear on a 25-merge day')
    expect(posted).not.toContain('no James record')
    expect(v.calls.some((c) => c[1] === 'close')).toBe(true)
  })

  it('a blocked day leaves the day line unchecked as a cmd: item and the epic open as active', () => {
    const text = `- [x] the rule is in VISION.md: PR #1\n${DAY_ITEM}\n`
    const v = verifyIo({ code: 1, output: 'o/r#1: conflict\nfix-clear: not clear\n' })
    expect(runEpicVerify(['o/r', '7', '--evidence', evidence(text), '--fix-clear', 'o/r'], v.io)).toBe(0)
    const posted = v.calls[0]?.[6] ?? ''
    expect(posted).toContain('- [ ] `cmd:` docketship fix-clear o/r')
    expect(posted).toContain('o/r#1: conflict')
    expect(v.calls.some((c) => c[1] === 'close')).toBe(false)
  })

  it('a quiet day leaves the day line unchecked', () => {
    const text = `${DAY_ITEM}\n`
    const v = verifyIo({ code: 0, output: 'fix-clear: quiet day (7 develop merges, 20 needed)\n' })
    runEpicVerify(['o/r', '7', '--evidence', evidence(text), '--fix-clear', 'o/r'], v.io)
    expect(v.calls[0]?.[6]).toContain('- [ ] `cmd:` docketship fix-clear o/r')
    expect(v.calls.some((c) => c[1] === 'close')).toBe(false)
  })

  it('a fix-clear that could not run (exit 3) leaves the day line as James: and posts the failure', () => {
    const text = `${DAY_ITEM}\n`
    const v = verifyIo({ code: 3, output: 'the docketship hub is not reachable\n' })
    runEpicVerify(['o/r', '7', '--evidence', evidence(text), '--fix-clear', 'o/r'], v.io)
    expect(v.calls[0]?.[6]).toContain('the docketship hub is not reachable')
    expect(v.calls.some((c) => c[1] === 'close')).toBe(false)
  })
})
