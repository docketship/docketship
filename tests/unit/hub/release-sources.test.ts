// docketship#3027: the hub's release source over an injected gh runner; no test spawns `gh`.
// The fake answers each `gh api` read in the shape its `--jq` filter produces, so the test pins the endpoint and the parse, not GitHub's raw JSON.
import { describe, expect, it } from 'vitest'
import { createReleaseSources } from '../../../packages/hub/src/release-sources.ts'

interface CheckRun {
  name: string
  status: string
  conclusion: string | null
  startedAt: string
}

const HEAD = 'abc123'
const LAST_MERGE_AT = '2026-11-10T12:00:00Z'
const green = (name: string): CheckRun => ({ name, status: 'completed', conclusion: 'success', startedAt: '2026-11-10T12:30:00Z' })

function fakeGh(options: { checks?: CheckRun[]; aheadBy?: number; pipecraftrc?: string; failOn?: string; workflows?: Array<{ name: string; path: string }> } = {}) {
  const calls: string[][] = []
  const aheadBy = options.aheadBy ?? 14
  const titles = Array.from({ length: aheadBy }, (_, i) => `feat: merge ${i + 1}`)
  const out = (stdout: string) => ({ stdout, stderr: '', code: 0 }) as never
  return {
    calls,
    port: {
      run: async (args: readonly string[]) => {
        calls.push([...args])
        const endpoint = args[1] ?? ''
        if (options.failOn !== undefined && endpoint.includes(options.failOn)) throw new Error(`gh: ${endpoint} failed`)
        if (endpoint.endsWith('/contents/.pipecraftrc')) return out(Buffer.from(options.pipecraftrc ?? 'finalBranch: main\n').toString('base64'))
        if (endpoint.includes('/compare/')) return out(JSON.stringify({ aheadBy, titles, lastMergeAt: LAST_MERGE_AT }))
        if (endpoint.endsWith('/branches/develop')) return out(`${HEAD}\n`)
        if (endpoint.endsWith('/actions/workflows')) return out((options.workflows ?? [{ name: 'CI', path: '.github/workflows/ci.yml' }, { name: 'staging smoke test', path: '.github/workflows/smoke.yml' }]).map((w) => JSON.stringify(w)).join('\n'))
        if (endpoint.includes('/check-runs')) return out((options.checks ?? [green('ci'), green('staging smoke test')]).map((run) => JSON.stringify(run)).join('\n'))
        if (/\/commits\/(main|prod)$/.test(endpoint)) return out('2026-11-01T00:00:00Z\n')
        return out('')
      },
    },
  }
}

const sourcesOver = (gh: ReturnType<typeof fakeGh>, repos = ['acme/app']) =>
  createReleaseSources({ gh: gh.port, repos: () => repos, bugs: async () => [], now: () => new Date('2026-11-11T00:00:00Z'), windowMs: 60_000, warn: () => undefined })

describe('hub release sources', () => {
  it('reads a repo with 14 merges ahead of main as mergesAhead 14, the 14 titles newest first, the develop head, and ciGreen false when a develop check run failed', async () => {
    const gh = fakeGh({ checks: [green('ci'), { name: 'e2e', status: 'completed', conclusion: 'failure', startedAt: '2026-11-10T12:30:00Z' }, green('staging smoke test')] })
    const [facts, ...rest] = await sourcesOver(gh).facts()
    expect(rest).toEqual([])
    expect(facts).toMatchObject({ repo: 'acme/app', mergesAhead: 14, headSha: HEAD, ciGreen: false, lastReleaseAt: '2026-11-01T00:00:00Z', compareUrl: 'https://github.com/acme/app/compare/main...develop', bugs: [] })
    expect(facts?.changelog).toHaveLength(14)
    expect(facts?.changelog[0]).toBe('feat: merge 14')
    expect(facts?.changelog[13]).toBe('feat: merge 1')
  })

  it('reads ciGreen true and smokePassedAfterLastMerge true when every develop check passed and a smoke check passed after the last merge', async () => {
    const [facts] = await sourcesOver(fakeGh()).facts()
    expect(facts).toMatchObject({ ciGreen: true, smokePassedAfterLastMerge: true })
  })

  it('reads smokePassedAfterLastMerge false when the repo defines a smoke workflow that has no check run on the develop head (a missing check is not a passing check)', async () => {
    const [facts] = await sourcesOver(fakeGh({ checks: [green('ci')] })).facts()
    expect(facts).toMatchObject({ ciGreen: true, smokePassedAfterLastMerge: false })
  })

  // 2026-12-13: two watched repos (workflows CI, Clean install and npm Publish in one; verify in the other) hold no smoke workflow, so the hold "staging smoke test has not passed since the last merge" never cleared and Rerun smoke answered "no finished smoke run".
  it('reads smokePassedAfterLastMerge true for a repo whose workflows hold no smoke test: nothing there can run, so nothing is missing', async () => {
    const gh = fakeGh({ checks: [green('ci')], workflows: [{ name: 'CI', path: '.github/workflows/ci.yml' }, { name: 'Clean install', path: '.github/workflows/clean-install.yml' }] })
    const [facts] = await sourcesOver(gh).facts()
    expect(facts).toMatchObject({ ciGreen: true, smokePassedAfterLastMerge: true })
    expect(gh.calls.some((c) => c[1] === 'repos/acme/app/actions/workflows')).toBe(true)
  })

  it('reads smokePassedAfterLastMerge false when the workflow list cannot be read (an unread list is not proof that no smoke test exists)', async () => {
    const [facts] = await sourcesOver(fakeGh({ checks: [green('ci')], failOn: '/actions/workflows' })).facts()
    expect(facts).toMatchObject({ ciGreen: true, smokePassedAfterLastMerge: false })
  })

  it('reads smokePassedAfterLastMerge false when the smoke check started before the last merge, or has not finished', async () => {
    const stale: CheckRun = { name: 'smoke', status: 'completed', conclusion: 'success', startedAt: '2026-11-10T11:00:00Z' }
    expect((await sourcesOver(fakeGh({ checks: [green('ci'), stale] })).facts())[0]?.smokePassedAfterLastMerge).toBe(false)
    const running: CheckRun = { name: 'smoke', status: 'in_progress', conclusion: null, startedAt: '2026-11-10T12:30:00Z' }
    const [facts] = await sourcesOver(fakeGh({ checks: [green('ci'), running] })).facts()
    expect(facts).toMatchObject({ smokePassedAfterLastMerge: false, ciGreen: false, ciGap: 'running' })
  })

  it('reads ciGreen false for a develop head with no check runs at all', async () => {
    expect((await sourcesOver(fakeGh({ checks: [] })).facts())[0]).toMatchObject({ ciGreen: false, ciGap: 'none' })
  })

  it('compares against the production branch the repo\'s .pipecraftrc names as finalBranch', async () => {
    const gh = fakeGh({ pipecraftrc: 'branchFlow: [develop, prod]\nfinalBranch: "prod"\n' })
    const [facts] = await sourcesOver(gh).facts()
    expect(gh.calls.some((call) => call[1] === 'repos/acme/app/compare/prod...develop')).toBe(true)
    expect(facts?.compareUrl).toBe('https://github.com/acme/app/compare/prod...develop')
  })

  it('compares against main when the repo has no .pipecraftrc', async () => {
    const gh = fakeGh({ failOn: '.pipecraftrc' })
    await sourcesOver(gh).facts()
    expect(gh.calls.some((call) => call[1] === 'repos/acme/app/compare/main...develop')).toBe(true)
  })

  it('reads a repo with nothing ahead with one compare call and no check read', async () => {
    const gh = fakeGh({ aheadBy: 0 })
    const [facts] = await sourcesOver(gh).facts()
    expect(facts).toMatchObject({ mergesAhead: 0, changelog: [] })
    expect(gh.calls.some((call) => (call[1] ?? '').includes('/check-runs'))).toBe(false)
  })

  it('reads each repo once per window, and leaves out a repo whose read failed while keeping the others', async () => {
    const gh = fakeGh({ failOn: 'acme/broken' })
    const sources = sourcesOver(gh, ['acme/app', 'acme/broken'])
    expect((await sources.facts()).map((facts) => facts.repo)).toEqual(['acme/app'])
    const before = gh.calls.length
    await sources.facts()
    expect(gh.calls.length).toBe(before)
  })

  it('opens the repo\'s promotion through one gh call, the pipeline workflow on develop, and no call contains merge', async () => {
    const gh = fakeGh()
    await sourcesOver(gh).open('acme/app')
    expect(gh.calls).toEqual([['workflow', 'run', 'pipeline.yml', '--repo', 'acme/app', '--ref', 'develop']])
    expect(gh.calls.flat().some((arg) => /merge/i.test(arg))).toBe(false)
  })

  it('skips repos whose resolved promotion_branch is null and uses the configured branch when set', async () => {
    const gh = fakeGh()
    const branches: Record<string, string | null> = { 'acme/app': 'prod', 'acme/side': null }
    const sources = createReleaseSources({
      gh: gh.port,
      repos: () => ['acme/app', 'acme/side'],
      promotionBranchOf: (repo) => branches[repo],
      bugs: async () => [],
      now: () => new Date('2026-11-11T00:00:00Z'),
      windowMs: 60_000,
      warn: () => undefined,
    })
    const facts = await sources.facts()
    expect(facts.map((f) => f.repo)).toEqual(['acme/app'])
    expect(facts[0]?.compareUrl).toBe('https://github.com/acme/app/compare/prod...develop')
    expect(gh.calls.some((call) => (call[1] ?? '').includes('acme/side'))).toBe(false)
  })
})
