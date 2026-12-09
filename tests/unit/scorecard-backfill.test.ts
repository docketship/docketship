// docketship#4094, #4162: `docketship scorecard backfill` asks the running hub to re-read its open PR rows (`POST /api/scorecard:backfill`) and prints the hub's counts. It opens no
// `hub.sqlite` and runs no `gh` of its own, so every row write happens in the hub process.
import { describe, expect, it } from 'vitest'
import { runScorecardBackfill } from '../../src/cli/commands/scorecard-cli.js'

const HUB = { url: 'https://hub.example/', token: 'tok' }

interface Call { url: string; method: string | undefined; auth: string | null; body: unknown }

function setup(answer: () => Response | Promise<Response>, hub: { url: string; token: string } | null = HUB) {
  const calls: Call[] = []
  const run = async (argv: string[]) => {
    let out = ''
    let err = ''
    const code = await runScorecardBackfill(argv, {
      ...(hub === null ? { env: {}, envFile: '/nonexistent/env' } : { hub }),
      fetch: (async (url: string, init?: RequestInit) => {
        calls.push({ url, method: init?.method, auth: new Headers(init?.headers).get('authorization'), body: JSON.parse(String(init?.body ?? 'null')) })
        return answer()
      }) as typeof fetch,
      out: (text) => (out += text),
      err: (text) => (err += text),
    })
    return { code, out, err }
  }
  return { calls, run }
}

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

describe('docketship scorecard backfill (docketship#4162)', () => {
  it('posts to the hub and prints the counts the hub answers', async () => {
    const { calls, run } = setup(() => json({ read: 3, wrote: 3, dayRows: 4, failed: [] }))
    const result = await run(['backfill', '--since', '14d'])
    expect(result).toEqual({ code: 0, out: 're-read 3 PRs, wrote 3 humanCommits\nwrote 4 day rows\n', err: '' })
    expect(calls).toEqual([{ url: 'https://hub.example/api/scorecard:backfill', method: 'POST', auth: 'Bearer tok', body: { sinceDays: 14 } }])
  })

  // docketship#4095: the window of the day rows is --since days ending at --until, and the hub resolves a missing --until to its own now.
  it('sends the day-row window as sinceDays and an ISO until', async () => {
    const { calls, run } = setup(() => json({ read: 0, wrote: 0, dayRows: 0, failed: [] }))
    const result = await run(['backfill', '--since', '14d', '--until', '2026-11-23T00:00:00Z'])
    expect(result.out).toBe('re-read 0 PRs, wrote 0 humanCommits\nwrote 0 day rows\n')
    expect(calls[0]?.body).toEqual({ sinceDays: 14, until: '2026-11-23T00:00:00.000Z' })
  })

  it('names each repo whose day-row read failed on stderr and exits 3', async () => {
    const { run } = setup(() => json({ read: 0, wrote: 0, dayRows: 1, failed: ['acme/app: GitHub answered 502'] }))
    const result = await run(['backfill', '--since', '14d'])
    expect(result.code).toBe(3)
    expect(result.out).toContain('wrote 1 day rows\n')
    expect(result.err).toBe('not read: acme/app: GitHub answered 502\n')
  })

  it('sends dryRun and prints the would-read count under --dry-run', async () => {
    const { calls, run } = setup(() => json({ read: 3, wrote: 0, dayRows: 0, failed: [] }))
    const result = await run(['backfill', '--since', '14d', '--dry-run'])
    expect(result).toEqual({ code: 0, out: 'dry run: would re-read 3 PRs, 0 writes\n', err: '' })
    expect(calls[0]?.body).toEqual({ dryRun: true })
  })

  it('names each PR the hub could not read on stderr and exits 3', async () => {
    const { run } = setup(() => json({ read: 3, wrote: 2, dayRows: 0, failed: ['acme/app pr#2: GitHub answered 502'] }))
    const result = await run(['backfill', '--since', '14d'])
    expect(result.code).toBe(3)
    expect(result.out).toBe('re-read 3 PRs, wrote 2 humanCommits\nwrote 0 day rows\n')
    expect(result.err).toBe('not read: acme/app pr#2: GitHub answered 502\n')
  })

  it('exits 1 naming the hub URL when the hub does not answer, and 1 when it answers an error', async () => {
    const down = setup(() => { throw new Error('connect ECONNREFUSED') })
    const refused = await down.run(['backfill', '--since', '14d'])
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('https://hub.example')
    const bad = await setup(() => json({ message: 'no' }, 403)).run(['backfill', '--since', '14d'])
    expect(bad.code).toBe(1)
    expect(bad.err).toContain('403')
  })

  it('exits 1 with no request when no hub URL and token are configured', async () => {
    const { calls, run } = setup(() => json({}), null)
    const result = await run(['backfill', '--since', '14d'])
    expect(result.code).toBe(1)
    expect(result.err).toContain('DOCKETSHIP_HUB_URL')
    expect(calls).toEqual([])
  })

  it('prints the usage and exits 2 for a missing or malformed --since', async () => {
    const { calls, run } = setup(() => json({}))
    expect((await run(['backfill'])).code).toBe(2)
    expect((await run(['backfill', '--since', 'soon'])).code).toBe(2)
    expect((await run(['backfill', '--since', '14d', '--until', 'soon'])).code).toBe(2)
    expect(calls).toEqual([])
  })
})
