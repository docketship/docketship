// docketship#133: one exported check list (`READINESS_CHECKS`) that `doctor`, `health`, `setup`, `join` and the hub all run. A check whose probes the caller did not pass reads `n/a`, so each surface passes what it has and a check added once runs everywhere.
import { describe, expect, it } from 'vitest'
import { failedChecks, READINESS_CHECKS, READINESS_IDS, resultLines, runReadiness, type ReadinessContext, type ReadinessReport } from '../../src/readiness/checks.js'
import type { DoctorProbes } from '../../src/readiness/probes.js'
import { SUPPORTED_T3 } from '../../src/t3/supported.js'
import { T3_READ_SCHEMA } from '../../src/t3/read-schema.js'

const NOW = new Date('2026-12-13T10:00:00.000Z')

/** A `run` probe where each program in `broken` rejects with its message. */
function runWith(broken: Record<string, string> = {}): DoctorProbes['run'] {
  return async (file) => {
    const message = broken[file]
    if (message !== undefined) throw new Error(message)
    return file === 'tailscale' ? JSON.stringify({ Self: { DNSName: 'hub.example.test.' } }) : `${file} 1.0.0`
  }
}

function machine(over: Partial<DoctorProbes> = {}): DoctorProbes {
  const columns = Object.fromEntries(Object.entries(T3_READ_SCHEMA).map(([table, names]) => [table, [...names]]))
  return {
    nodeVersion: '24.1.0',
    nodeRange: '>=24',
    run: runWith(),
    t3Environment: async () => ({ serverVersion: '0.1.8', orchestrationProtocolVersion: SUPPORTED_T3.protocol }),
    t3DbPath: '/home/u/.t3/userdata/statev2.sqlite',
    t3Columns: (table) => columns[table] ?? null,
    t3Url: 'http://127.0.0.1:3773',
    hubToken: 'set',
    config: { githubApp: true, stateStore: 'sqlite', relay: false },
    ...over,
  }
}

const run = (ctx: ReadinessContext): Promise<ReadinessReport> => runReadiness(ctx, () => NOW)

describe('READINESS_CHECKS', () => {
  it('lists each id once, and READINESS_IDS is that list in order', () => {
    expect(READINESS_IDS).toEqual(READINESS_CHECKS.map((check) => check.id))
    expect(new Set(READINESS_IDS).size).toBe(READINESS_IDS.length)
    expect(READINESS_IDS).toEqual(expect.arrayContaining(['node', 'tailscale', 't3', 't3-database', 'claude', 'gh', 'github-app', 'state-store', 'agent-link', 'relay', 'registry', 'repo-token', 'aliases', 'mirror', 'labels', 'leak', 'store', 'hub', 'machines']))
  })
})

describe('runReadiness', () => {
  it('returns a result for every id in the list, stamped with the clock', async () => {
    const report = await run({ machine: machine() })
    expect(Object.keys(report.results)).toEqual([...READINESS_IDS])
    expect(report.checkedAt).toBe('2026-12-13T10:00:00.000Z')
  })

  it('reads a check whose probes the caller did not pass as n/a, and prints no line for it', async () => {
    const report = await run({ machine: machine() })
    for (const id of ['registry', 'repo-token', 'aliases', 'mirror', 'labels', 'leak', 'store', 'hub', 'machines'] as const) {
      expect(report.results[id]?.status).toBe('n/a')
      expect(resultLines(report.results[id]!)).toEqual([])
    }
    expect(failedChecks(report)).toEqual([])
  })

  it('reads every id as n/a when the context holds no probes', async () => {
    const report = await run({})
    expect(Object.values(report.results).every((result) => result.status === 'n/a')).toBe(true)
  })

  it('names a failed check, its problem and its fix', async () => {
    const report = await run({ machine: machine({ run: runWith({ gh: 'gh: command not found' }) }) })
    expect(failedChecks(report)).toEqual([{ id: 'gh', summary: 'gh: gh: command not found', fix: 'install gh (brew install gh) and run `gh auth login`' }])
    expect(resultLines(report.results.gh!)).toEqual(['fail gh: gh: command not found; fix: install gh (brew install gh) and run `gh auth login`'])
  })

  it('turns a check that throws into a failed result instead of rejecting', async () => {
    const report = await run({ machine: machine(), registry: async () => { throw new Error('registry exploded') } })
    expect(report.results.registry?.status).toBe('fail')
    expect(report.results.registry?.summary).toContain('registry exploded')
    expect(report.results.node?.status).toBe('ok')
  })

  it('reads a failure the machine does not need as skip: a hub-only machine runs no T3 Code or Claude Code', async () => {
    const probes = machine({ run: runWith({ claude: 'claude: not found' }), t3Environment: async () => { throw new Error('ECONNREFUSED') } })
    const strict = await run({ machine: probes })
    expect(strict.results.claude?.status).toBe('fail')
    expect(strict.results.t3?.status).toBe('fail')
    const hubOnly = await run({ machine: probes, expect: { t3: false, claude: false } })
    expect(hubOnly.results.claude?.status).toBe('skip')
    expect(hubOnly.results.t3?.status).toBe('skip')
    expect(hubOnly.results['t3-database']?.status).toBe('ok')
    expect(failedChecks(hubOnly)).toEqual([])
  })

  it('maps a live component: up is ok, degraded is warn, down is fail with a fix, off and unknown are skip', async () => {
    const component = (status: 'up' | 'degraded' | 'down' | 'off' | 'unknown', reason: string | null = null) => async () => ({ status, reason })
    const report = await run({ live: { store: component('down', 'database is locked'), relay: component('off'), hub: component('up'), machines: component('degraded', 'Mini is disconnected') } })
    expect(report.results.store).toMatchObject({ status: 'fail' })
    expect(report.results.store?.summary).toContain('database is locked')
    expect(report.results.store?.fix).not.toBeNull()
    expect(report.results.relay?.status).toBe('skip')
    expect(report.results.hub?.status).toBe('ok')
    expect(report.results.machines?.status).toBe('warn')
    expect(failedChecks(report).map((failure) => failure.id)).toEqual(['store'])
  })

  it('reports the registry probe: fails on a stale or unreadable tracker, keeps the exceeds-ceiling lines', async () => {
    const report = await run({ registry: async () => ({ lines: ['ok acme/app', 'stale old/name -> new/name', 'exceeds-ceiling acme/app: risk high, ceiling some (repo-file)'], stale: 1, unreadable: 0, archived: 0, problem: null }) })
    expect(report.results.registry?.status).toBe('fail')
    expect(resultLines(report.results.registry!)).toEqual(['ok acme/app', 'stale old/name -> new/name', 'exceeds-ceiling acme/app: risk high, ceiling some (repo-file)'])
    expect(failedChecks(report)[0]?.fix).toContain('docketship doctor --write')
  })

  it('fails the registry check on an archived tracker (docketship#137) and names the fix', async () => {
    const report = await run({ registry: async () => ({ lines: ['archived acme/old'], stale: 0, unreadable: 0, archived: 1, problem: null }) })
    expect(report.results.registry).toMatchObject({ status: 'fail', summary: 'registry: 1 archived' })
    expect(failedChecks(report)[0]?.fix).toContain('unarchive')
  })

  it('reads each doctor pass (repo-token, aliases, mirror, labels): a fault count fails, all-skip lines skip, no lines is ok, null is n/a', async () => {
    const report = await run({
      passes: {
        repoToken: async () => ({ lines: ['fail repo-token DOCKETSHIP_API_TOKEN: POST /api/repos/acme/app:token answered 403; fix: mint a token'], failed: 1, fix: 'the fix is on each failing line above' }),
        aliases: async () => ({ lines: [], failed: 0, fix: null }),
        mirror: async () => null,
      },
    })
    expect(report.results['repo-token']).toMatchObject({ status: 'fail', summary: 'repo-token: 1 failed' })
    expect(resultLines(report.results['repo-token']!)).toEqual(['fail repo-token DOCKETSHIP_API_TOKEN: POST /api/repos/acme/app:token answered 403; fix: mint a token'])
    expect(report.results.aliases?.status).toBe('ok')
    expect(resultLines(report.results.aliases!)).toEqual([])
    expect(report.results.mirror?.status).toBe('n/a')
    const skipped = await run({ passes: { repoToken: async () => ({ lines: ['skip repo-token: DOCKETSHIP_HUB_URL is not set (this machine reaches no hub)'], failed: 0, fix: null }) } })
    expect(skipped.results['repo-token']?.status).toBe('skip')
  })

  // docketship#138: seven green PRs sat at "Auto-merges at" for 18 hours behind a stack hold; the hub's readiness run lists each stalled row with the reason its merge-stalled record names.
  it('lists each stalled merge row with its hold reason: fail with one line per row, ok when none, n/a with no probe (docketship#138)', async () => {
    const stalled = await run({
      live: {
        stalledMerges: async () => [
          { subject: 'pr:acme/app#7', reason: 'it stacks on #52, which has not merged', at: '2026-12-13T09:00:00.000Z' },
          { subject: 'pr:acme/app#9', reason: '#8 has an updated branch whose checks are running; one branch update at a time', at: '2026-12-13T09:05:00.000Z' },
        ],
      },
    })
    expect(stalled.results['merge-stalled']).toMatchObject({ status: 'fail', summary: 'merge-stalled: 2 auto PRs sit past their merge time with a hold' })
    expect(resultLines(stalled.results['merge-stalled']!)).toEqual([
      'fail merge-stalled pr:acme/app#7: it stacks on #52, which has not merged',
      'fail merge-stalled pr:acme/app#9: #8 has an updated branch whose checks are running; one branch update at a time',
    ])
    expect(failedChecks(stalled).map((failure) => failure.id)).toEqual(['merge-stalled'])
    expect((await run({ live: { stalledMerges: async () => [] } })).results['merge-stalled']).toMatchObject({ status: 'ok' })
    expect((await run({ machine: machine() })).results['merge-stalled']?.status).toBe('n/a')
  })
})
