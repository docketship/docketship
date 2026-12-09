import { describe, expect, it } from 'vitest'
import { t3LinksMain, type T3LinksPorts } from '../../src/cli/commands/t3-links-cli.js'

// docketship#2542: `docketship t3-links [--within <days>] [--json]` reads `t3 environment list --json`, prints each link's expiry and the renewal
// command, and exits 1 when a link expires within the window (7 days by default) or already has.

const BETA = {
  environmentId: '3987b81e-654b-422f-9bf5-9cadbf4c22ee',
  label: 'Beta',
  urls: ['https://beta.tailnet-example.ts.net:3778', 'https://prod-0eecc8c1cd95879b.t3coderelay.com'],
  access: 'approval-required',
  linkedAt: '2026-11-08T23:24:29.301Z',
  expiresAt: '2026-12-08T23:24:29.301Z',
  lastReachedAt: '2026-11-09T00:20:40.258Z',
  lastError: null,
  status: 'reachable',
}
const ALPHA = {
  ...BETA,
  environmentId: '3727c7fe-0000-4000-8000-000000000000',
  label: 'Alpha',
  urls: ['https://alpha.tailnet-example.ts.net:3773', 'https://prod-e394b842b162e639.t3coderelay.com'],
  expiresAt: '2026-12-08T23:23:37.182Z',
}

function run(args: string[], list: unknown[] | { throws: string }, now: string) {
  const out: string[] = []
  const err: string[] = []
  const ports: T3LinksPorts = {
    async listEnvironments() {
      if (!Array.isArray(list)) throw new Error(list.throws)
      return JSON.stringify(list)
    },
    now: () => new Date(now),
    async notify() {},
  }
  const code = t3LinksMain(args, { out: (line) => out.push(line), err: (line) => err.push(line) }, ports)
  return code.then((exit) => ({ exit, out: out.join('\n'), err: err.join('\n') }))
}

describe('docketship t3-links', () => {
  it('prints each link expiry and the renewal command, and exits 0 when none expires within 7 days', async () => {
    const { exit, out } = await run([], [BETA, ALPHA], '2026-11-09T00:00:00Z')
    expect(exit).toBe(0)
    expect(out).toContain('Beta')
    expect(out).toContain('expires 2026-12-08T23:24:29.301Z (29 days)')
    expect(out).toContain('Alpha')
    expect(out).toContain('expires 2026-12-08T23:23:37.182Z (29 days)')
    expect(out).toContain(
      'renew: t3 environment link https://beta.tailnet-example.ts.net:3778 --url https://prod-0eecc8c1cd95879b.t3coderelay.com --pairing-code <code> --access approval-required',
    )
    expect(out).toContain(
      'renew: t3 environment link https://alpha.tailnet-example.ts.net:3773 --url https://prod-e394b842b162e639.t3coderelay.com --pairing-code <code> --access approval-required',
    )
    expect(out).toContain('t3 auth pairing create --json --ttl 5m')
  })

  it('exits 1 and names the link when it expires within 7 days', async () => {
    const { exit, out } = await run([], [BETA, ALPHA], '2026-12-02T00:00:00Z')
    expect(exit).toBe(1)
    expect(out).toContain('Beta: expires 2026-12-08T23:24:29.301Z (6 days) EXPIRING')
    expect(out).toContain('Alpha: expires 2026-12-08T23:23:37.182Z (6 days) EXPIRING')
  })

  it('exits 0 at 8 days and 1 at exactly 7 days', async () => {
    expect((await run([], [BETA], '2026-12-01T00:00:00Z')).exit).toBe(0)
    expect((await run([], [BETA], '2026-12-01T23:24:29.301Z')).exit).toBe(1)
  })

  it('exits 1 for a link that has already expired', async () => {
    const { exit, out } = await run([], [BETA], '2026-12-10T00:00:00Z')
    expect(exit).toBe(1)
    expect(out).toContain('Beta: expired 2026-12-08T23:24:29.301Z EXPIRED')
  })

  it('flags only the links inside the window when the two expiries differ', async () => {
    const later = { ...ALPHA, expiresAt: '2027-01-08T23:23:37.182Z' }
    const { exit, out } = await run([], [BETA, later], '2026-12-05T00:00:00Z')
    expect(exit).toBe(1)
    expect(out).toContain('Beta: expires 2026-12-08T23:24:29.301Z (3 days) EXPIRING')
    expect(out).not.toMatch(/Alpha:.*EXPIRING/)
  })

  it('takes the window from --within', async () => {
    expect((await run(['--within', '30'], [BETA], '2026-11-09T00:00:00Z')).exit).toBe(1)
    expect((await run(['--within', '3'], [BETA], '2026-12-02T00:00:00Z')).exit).toBe(0)
  })

  it('prints one JSON object per link with --json', async () => {
    const { exit, out } = await run(['--json'], [BETA], '2026-12-05T00:00:00Z')
    expect(exit).toBe(1)
    const parsed = JSON.parse(out) as { links: Array<Record<string, unknown>>; expiring: boolean }
    expect(parsed.expiring).toBe(true)
    expect(parsed.links[0]).toMatchObject({
      label: 'Beta',
      expiresAt: '2026-12-08T23:24:29.301Z',
      daysLeft: 3,
      expiring: true,
      renew: 't3 environment link https://beta.tailnet-example.ts.net:3778 --url https://prod-0eecc8c1cd95879b.t3coderelay.com --pairing-code <code> --access approval-required',
    })
  })

  it('exits 3 and says so when t3 cannot list the links', async () => {
    const { exit, err } = await run([], { throws: 'spawn t3 ENOENT' }, '2026-11-09T00:00:00Z')
    expect(exit).toBe(3)
    expect(err).toContain('cannot read t3 environment list: spawn t3 ENOENT')
  })

  it('exits 3 when the list output is not the expected JSON', async () => {
    const out: string[] = []
    const err: string[] = []
    const exit = await t3LinksMain([], { out: (l) => out.push(l), err: (l) => err.push(l) }, { listEnvironments: async () => 'no environment command', notify: async () => {}, now: () => new Date('2026-11-09T00:00:00Z') })
    expect(exit).toBe(3)
    expect(err.join('\n')).toContain('t3 environment list --json did not print the expected JSON')
  })

  it('passes --t3 to the port and exits 2 when --t3 has no value', async () => {
    const seen: Array<string | undefined> = []
    const io = { out: () => {}, err: () => {} }
    const ports: T3LinksPorts = { listEnvironments: async (t3Path) => (seen.push(t3Path), '[]'), notify: async () => {}, now: () => new Date('2026-11-09T00:00:00Z') }
    expect(await t3LinksMain(['--t3', '/opt/t3'], io, ports)).toBe(0)
    expect(await t3LinksMain([], io, ports)).toBe(0)
    expect(await t3LinksMain(['--t3'], io, ports)).toBe(2)
    expect(seen).toEqual(['/opt/t3', undefined])
  })

  it('exits 2 on a bad argument', async () => {
    const { exit, err } = await run(['--within', 'soon'], [BETA], '2026-11-09T00:00:00Z')
    expect(exit).toBe(2)
    expect(err).toContain('usage: t3-links')
  })

  it('exits 0 and says no link is held when the list is empty', async () => {
    const { exit, out } = await run([], [], '2026-11-09T00:00:00Z')
    expect(exit).toBe(0)
    expect(out).toContain('no T3 environment links')
  })
})
