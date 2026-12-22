// docketship#5109: a held release's Stalled button names the action its thread performs. `bug past budget` and `a bug stops the project` start the oldest such bug (its Fix thread), never Retry CI.
import { describe, expect, it } from 'vitest'
import { bugView, compareBugs, type ListedBug, type Tier } from '../../../src/core/bug-budget.js'
import { stalledView } from '../../../src/page/v2/model.js'

const NOW = Date.parse('2026-12-02T00:00:00Z')
const DAY = 86_400_000
const REPO = 'acme/app'

/** One listed bug as the hub's `GET /api/bugs` answers it, `ageDays` old. */
function bug(number: number, tier: Tier | null, ageDays: number): ListedBug {
  const createdAt = new Date(NOW - ageDays * DAY).toISOString()
  return { key: `story:${REPO}#${number}`, number, title: `bug ${number}`, url: `https://github.com/${REPO}/issues/${number}`, tier: tier ?? 'broken', tierSet: tier !== null, createdAt, failedFixes: 0, fixState: 'no fix yet', view: bugView({ tier, createdAt, failedFixes: 0 }, NOW) }
}

const CI = 'develop CI is not green'
const BUDGET = 'bug past budget'
const STOPS = 'a bug stops the project'
const SMOKE = 'staging smoke test has not passed since the last merge'

const rowFor = (blocker: string, bugs: readonly ListedBug[] = []): ReturnType<typeof stalledView>['rows'][number] => {
  const row = stalledView([], [{ repo: REPO, blocker }], { [REPO]: bugs }).rows[0]
  if (row === undefined) throw new Error('no held row')
  return row
}

describe('held release button by blocker', () => {
  // The listed bugs arrive in `compareBugs` order (more severe tier first, then older first), as `bugList` sorts them.
  const listed = [bug(2111, 'stops-project', 3), bug(2080, null, 20), bug(2175, null, 12), bug(2507, null, 9), bug(2400, 'rough', 40)]

  it('develop CI is not green keeps Retry CI', () => {
    expect(rowFor(CI, listed)).toMatchObject({ button: 'Retry CI', press: { kind: 'release', repo: REPO, check: 'ci' } })
  })

  // Live, 2026-12-22: Retry CI failed on both held releases, one with its CI still running and one in a repo with no workflow.
  it('a release whose develop CI is still running is not stalled, so it draws no row', () => {
    expect(stalledView([], [{ repo: 'acme/app', blocker: 'develop CI is still running' }]).rows).toEqual([])
  })

  it('a release whose repo has no CI starts a thread, since there is nothing to retry', () => {
    expect(stalledView([], [{ repo: 'acme/app', blocker: 'develop has no CI checks' }]).rows[0]).toMatchObject({ button: 'Set up CI', press: { kind: 'discuss' } })
  })

  it('the smoke blocker keeps Rerun smoke', () => {
    expect(rowFor(SMOKE, listed)).toMatchObject({ button: 'Rerun smoke', press: { kind: 'release', repo: REPO, check: 'smoke' } })
  })

  it('bug past budget presses Start on the first bug past budget in compareBugs order', () => {
    // #2111 is `stops-project` (1 day budget) and 3 days old, so it is past budget and sorts ahead of the broken bugs.
    expect(rowFor(BUDGET, listed)).toMatchObject({ button: 'Fix #2111', press: { kind: 'row', key: `story:${REPO}#2111`, op: 'start' } })
  })

  it('bug past budget skips a listed bug that is still inside its budget and takes the oldest broken bug', () => {
    const inside = bug(2300, null, 2)
    expect(rowFor(BUDGET, [inside, bug(2080, null, 20), bug(2175, null, 12)])).toMatchObject({ button: 'Fix #2080', press: { kind: 'row', key: `story:${REPO}#2080`, op: 'start' } })
  })

  it('a bug stops the project presses Start on the first bug in a tier that stops something', () => {
    expect(rowFor(STOPS, [bug(2080, null, 20), bug(2111, 'stops-project', 3), bug(2112, 'stops-all', 1)].sort(compareBugs))).toMatchObject({ press: { kind: 'row', key: `story:${REPO}#2112`, op: 'start' }, button: 'Fix #2112' })
  })

  it('a bug blocker never reads Retry CI', () => {
    for (const blocker of [BUDGET, STOPS]) expect(rowFor(blocker, listed).button).not.toBe('Retry CI')
  })

  it('a bug blocker with no bug read yet falls back to Second look, which starts a thread', () => {
    for (const blocker of [BUDGET, STOPS]) expect(rowFor(blocker)).toMatchObject({ button: 'Second look', press: { kind: 'discuss' } })
  })

  it('finds the repo\'s bugs whatever the case of the repo name', () => {
    const row = stalledView([], [{ repo: 'Acme/App', blocker: BUDGET }], { 'acme/app': [bug(2080, null, 20)] }).rows[0]
    expect(row).toMatchObject({ button: 'Fix #2080' })
  })
})
