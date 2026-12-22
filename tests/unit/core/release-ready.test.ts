// docketship#2956 (reqts/picker-home-redesign.md, piece 6): a project is ready to release when develop is green, no bug is past budget, nothing stops the project, and the staging smoke test passed after the last merge.
import { describe, expect, it } from 'vitest'
import { NOTHING_TO_RELEASE, releaseAsk, releaseInputOf, releaseReady, type ReleaseFacts } from '../../../src/core/release-ready.js'
import { checkAsk } from '../../../src/core/ask.js'
import { OWNER_ONLY_DEFAULT } from '../../../src/core/answer-pass.js'

const NOW = Date.parse('2026-11-10T00:00:00Z')
const DAY = 86_400_000
const agoDays = (days: number): string => new Date(NOW - days * DAY).toISOString()

const green = { ciGreen: true, bugsPastBudget: 0, stopsProject: 0, smokePassedAfterLastMerge: true, mergesAhead: 14 }

describe('releaseReady', () => {
  it('is ready when the four checks pass and 14 merges wait', () => {
    expect(releaseReady(green)).toEqual({ ready: true })
  })

  it('names `bug past budget` as the blocker when a bug is past its budget', () => {
    expect(releaseReady({ ...green, bugsPastBudget: 1 })).toEqual({ ready: false, blocker: 'bug past budget' })
  })

  it('names a failing develop CI, a bug that stops the project, and a smoke test that did not pass', () => {
    expect(releaseReady({ ...green, ciGreen: false })).toEqual({ ready: false, blocker: 'develop CI is not green' })
    expect(releaseReady({ ...green, ciGreen: false, ciGap: 'running' })).toEqual({ ready: false, blocker: 'develop CI is still running' })
    expect(releaseReady({ ...green, ciGreen: false, ciGap: 'none' })).toEqual({ ready: false, blocker: 'develop has no CI checks' })
    expect(releaseReady({ ...green, stopsProject: 1 })).toEqual({ ready: false, blocker: 'a bug stops the project' })
    expect(releaseReady({ ...green, smokePassedAfterLastMerge: false })).toEqual({ ready: false, blocker: 'staging smoke test has not passed since the last merge' })
  })

  it('shows nothing when 0 merges are ahead, whatever the checks say', () => {
    expect(releaseReady({ ...green, mergesAhead: 0 })).toEqual({ ready: false, blocker: NOTHING_TO_RELEASE })
    expect(releaseReady({ ...green, mergesAhead: 0, bugsPastBudget: 2, ciGreen: false })).toEqual({ ready: false, blocker: NOTHING_TO_RELEASE })
  })
})

const facts = (over: Partial<ReleaseFacts> = {}): ReleaseFacts => ({
  repo: 'acme/app',
  ciGreen: true,
  smokePassedAfterLastMerge: true,
  mergesAhead: 14,
  lastReleaseAt: agoDays(6),
  changelog: ['feat: add order export (#12)', 'fix: stale cursor (#13)'],
  compareUrl: 'https://github.com/acme/app/compare/main...develop',
  headSha: 'abc1234',
  bugs: [],
  ...over,
})

describe('releaseInputOf', () => {
  it('counts a broken bug open 8 days as past budget, and a stops-project bug 2 hours old as stopping the project', () => {
    const input = releaseInputOf(
      facts({ bugs: [{ tier: 'broken', createdAt: agoDays(8) }, { tier: 'stops-project', createdAt: new Date(NOW - 2 * 3_600_000).toISOString() }, { tier: 'rough', createdAt: agoDays(90) }] }),
      NOW,
    )
    expect(input).toEqual({ ciGreen: true, bugsPastBudget: 1, stopsProject: 1, smokePassedAfterLastMerge: true, mergesAhead: 14 })
  })

  it('counts a stops-all bug as stopping the project', () => {
    expect(releaseInputOf(facts({ bugs: [{ tier: 'stops-all', createdAt: agoDays(0) }] }), NOW).stopsProject).toBe(1)
  })
})

describe('releaseAsk', () => {
  it('builds a Release ask with options Release and Not yet, the checks and the changelog as evidence, and passes checkAsk', () => {
    const ask = releaseAsk(facts(), NOW)
    expect(ask.class).toBe('production-merge')
    expect(ask.options.map((o) => o.label)).toEqual(['Release', 'Not yet'])
    expect(ask.pick).toBe('Release')
    expect(ask.why).toContain('14 merges waiting')
    expect(ask.why).toContain('6 days since the last release')
    expect(ask.why).toContain('develop CI green')
    expect(ask.why).toContain('no bug past budget')
    expect(ask.why).toContain('nothing stops the project')
    expect(ask.why).toContain('staging smoke test passed')
    expect(ask.options[0]?.pros).toContain('feat: add order export (#12)')
    expect(ask.options[0]?.evidence).toEqual(['https://github.com/acme/app/compare/main...develop'])
    expect(checkAsk(ask, OWNER_ONLY_DEFAULT)).toEqual({ ok: true })
  })

  it('reads `no release yet` when the repo has no earlier release', () => {
    expect(releaseAsk(facts({ lastReleaseAt: null }), NOW).why).toContain('no release yet')
  })
})
