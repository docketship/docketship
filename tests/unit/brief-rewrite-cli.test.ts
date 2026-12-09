// docketship#3454: `docketship brief rewrite [--apply]` reads the hub's needs-you rows, finds each card whose brief breaks the Recommendation rule (fewer than 2 options, no option marked
// (Recommended), a Recommendation that does not open with the marked label), and sends that card's thread an instruction to rewrite the brief. It prints "N rewritten, M remaining".
import { describe, expect, it } from 'vitest'
import { runBriefRewrite, type RewriteIo } from '../../src/cli/commands/brief-rewrite-cli.js'

const parts = (recommendation: string, options: string) => ({ what: 'Is PR 1577 ready?', why: 'It touches infra.', evidence: 'CI green.', recommendation, options })
// acme/app#1577: recommends "Mark reviewed" over Ready / Needs a fix / Blocked.
const BAD_1577 = parts('Mark reviewed. Nine lines of config.', '- Ready: Ada merges. - Needs a fix: name it. - Blocked: the check waits.')
const GOOD = parts('Merge. CI is green.', '- Merge (Recommended): the thread merges. - Hold: the PR waits.')
// docketship#3249: two options in one sentence parse as one choice.
const BAD_3249 = parts('Close the epic, because both items hold.', 'Close the epic (Ada closes it). Leave it open (Ada names the gap).')
const text = { op: 'answer-with-text' }
const row = (key: string, brief: unknown, actions: Array<{ op: string; disabled?: string }> = [text], questions?: unknown) => ({ repo: 'o/r', key, presentation: { actions, decision: { brief, ...(questions === undefined ? {} : { questions }) } } })

function setup(rows: unknown[], status = 200) {
  const out: string[] = []
  const err: string[] = []
  const posts: Array<{ url: string; text: string }> = []
  const io: RewriteIo = {
    out: (t) => void out.push(t),
    err: (t) => void err.push(t),
    hub: { url: 'https://hub.test', token: 'tkn' },
    fetch: (async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        posts.push({ url: String(url), text: (JSON.parse(String(init.body)) as { text: string }).text })
        return new Response('{}', { status })
      }
      return new Response(JSON.stringify({ data: rows }))
    }) as unknown as typeof fetch,
  }
  return { io, out, err, posts }
}

describe('brief rewrite', () => {
  it('sends each failing card\'s thread a rewrite instruction naming the failed rule, and counts it', async () => {
    const t = setup([row('pr:o/r#1577', BAD_1577), row('story:o/r#3249', BAD_3249), row('story:o/r#5', GOOD)])
    expect(await runBriefRewrite(['--apply'], t.io)).toBe(0)
    expect(t.posts.map((p) => p.url)).toEqual(['https://hub.test/api/rows/pr%3Ao%2Fr%231577:answer-with-text', 'https://hub.test/api/rows/story%3Ao%2Fr%233249:answer-with-text'])
    expect(t.posts[0]!.text).toContain('recommendation names no option')
    expect(t.posts[0]!.text).toContain('brief post o/r 1577 --pr --file')
    expect(t.posts[1]!.text).toContain('fewer than 2 options')
    expect(t.posts[1]!.text).toContain('brief post o/r 3249 --file')
    expect(t.out.join('')).toContain('2 rewritten, 0 remaining')
  })

  it('reads a card\'s structured questions before its prose Options', async () => {
    const unmarked = [{ question: 'Merge?', header: 'Merge', multiSelect: false, options: [{ label: 'Merge', description: 'Merges.' }, { label: 'Hold', description: 'Waits.' }] }]
    const t = setup([row('story:o/r#8', GOOD, [text], unmarked)])
    await runBriefRewrite(['--apply'], t.io)
    expect(t.posts).toHaveLength(1)
    expect(t.posts[0]!.text).toContain('recommendation names no option')
  })

  it('sends nothing without --apply and says how many it would rewrite', async () => {
    const t = setup([row('pr:o/r#1577', BAD_1577)])
    expect(await runBriefRewrite([], t.io)).toBe(0)
    expect(t.posts).toEqual([])
    expect(t.out.join('')).toContain('1 would rewrite, 0 remaining')
  })

  it('lists a failing card the hub offers no text action on as remaining, with its reason', async () => {
    const t = setup([row('pr:o/r#1577', BAD_1577, [{ op: 'close' }]), row('pr:o/r#9', BAD_1577, [{ op: 'reply', disabled: 'no thread' }])])
    await runBriefRewrite(['--apply'], t.io)
    expect(t.posts).toEqual([])
    expect(t.out.join('')).toContain('remaining pr:o/r#1577: the card takes no text')
    expect(t.out.join('')).toContain('0 rewritten, 2 remaining')
  })

  it('lists a card whose instruction the hub refuses as remaining with the status', async () => {
    const t = setup([row('pr:o/r#1577', BAD_1577)], 409)
    await runBriefRewrite(['--apply'], t.io)
    expect(t.out.join('')).toContain('remaining pr:o/r#1577: the hub answered 409')
    expect(t.out.join('')).toContain('0 rewritten, 1 remaining')
  })

  it('exits 1 naming the missing hub settings when no hub is configured', async () => {
    const t = setup([])
    expect(await runBriefRewrite([], { ...t.io, hub: undefined, env: {}, envFile: '/nonexistent/env' })).toBe(1)
    expect(t.err.join('')).toContain('DOCKETSHIP_HUB_URL')
  })
})
