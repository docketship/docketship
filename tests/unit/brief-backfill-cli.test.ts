// docketship#3244: `docketship brief backfill [--apply]` reads the hub's needs-you rows, converts each row's brief Options into a `docketship:questions` comment, and prints "N converted, M remaining".
import { describe, expect, it } from 'vitest'
import { runBriefBackfill, type BackfillIo } from '../../src/cli/commands/brief-backfill-cli.js'
import { parseBriefComment } from '../../src/core/brief.js'
import { fakeGitHub } from '../helpers/fakes/github.js'

const brief = (options: string): string => `<!-- docketship:brief {} -->\n## For James\n\n- What: Should the PR merge now?\n- Why James: held.\n- Evidence: CI green.\n- Recommendation: Merge. Green.\n- Options: ${options}`
const GOOD = brief('- Merge: lands it. - Wait: holds it.')
const BAD = brief('Merge it or close it, whichever James prefers.')
const row = (key: string, hasBrief = true) => ({ repo: 'o/r', key, presentation: hasBrief ? { decision: { brief: { what: 'w' } } } : { decision: {} } })
const lines = (bodies: Record<number, string[]>, number: number): string => (bodies[number] ?? []).map((body, i) => JSON.stringify({ id: number * 100 + i, body, user: 'u', userType: 'User', createdAt: null })).join('\n') + '\n'

function setup(rows: unknown[], bodies: Record<number, string[]>) {
  const out: string[] = []
  const err: string[] = []
  const seen: string[] = []
  const gh = fakeGitHub({ run: (args) => (args.includes('--paginate') ? lines(bodies, Number(/issues\/(\d+)\/comments/.exec(args.join(' '))?.[1])) : '') })
  const io: BackfillIo = {
    gh,
    out: (t) => void out.push(t),
    err: (t) => void err.push(t),
    hub: { url: 'https://hub.test', token: 'tkn' },
    fetch: (async (url: string) => { seen.push(String(url)); return new Response(JSON.stringify({ data: rows })) }) as unknown as typeof fetch,
  }
  const patches = (): Array<{ id: string; body: string }> => gh.runs.filter((a) => a.includes('PATCH')).map((a) => ({ id: /comments\/(\d+)/.exec(a.join(' '))![1]!, body: a.find((x) => x.startsWith('body='))!.slice(5) }))
  return { io, out, err, seen, patches, gh }
}

describe('brief backfill', () => {
  it('converts every convertible brief with --apply, prints the counts, and leaves a prose-only brief as remaining', async () => {
    const t = setup([row('story:o/r#1'), row('pr:o/r#2'), row('story:o/r#3'), row('story:o/r#4', false)], { 1: ['chatter', GOOD], 2: [GOOD], 3: [BAD] })
    expect(await runBriefBackfill(['--apply'], t.io)).toBe(0)
    expect(t.out.join('')).toContain('2 converted, 1 remaining')
    expect(t.patches().map((p) => p.id)).toEqual(['101', '200'])
    expect(parseBriefComment(t.patches()[0]!.body)?.questions?.[0]?.options.map((o) => o.label)).toEqual(['Merge (Recommended)', 'Wait'])
    expect(t.seen[0]).toContain('https://hub.test/api/rows?section=needs-you')
  })

  it('prints 0 converted on a second run over briefs that now carry the comment', async () => {
    const first = setup([row('story:o/r#1')], { 1: [GOOD] })
    await runBriefBackfill(['--apply'], first.io)
    const second = setup([row('story:o/r#1')], { 1: [first.patches()[0]!.body] })
    expect(await runBriefBackfill(['--apply'], second.io)).toBe(0)
    expect(second.out.join('')).toContain('0 converted, 0 remaining')
    expect(second.patches()).toEqual([])
  })

  it('writes nothing without --apply and says how many it would convert', async () => {
    const t = setup([row('story:o/r#1')], { 1: [GOOD] })
    expect(await runBriefBackfill([], t.io)).toBe(0)
    expect(t.patches()).toEqual([])
    expect(t.out.join('')).toContain('1 would convert, 0 remaining')
  })

  it('exits 1 naming the missing hub settings when no hub is configured', async () => {
    const t = setup([], {})
    expect(await runBriefBackfill([], { ...t.io, hub: undefined, env: {}, envFile: '/nonexistent/env' })).toBe(1)
    expect(t.err.join('')).toContain('DOCKETSHIP_HUB_URL')
  })
})
