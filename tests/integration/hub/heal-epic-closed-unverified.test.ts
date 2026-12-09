// docketship#4885 (reqts/self-healing.md) invariant `epic-closed-unverified`: GitHub closes an epic itself when a merged PR's body says `Closes #<epic>`, and no verify run ran.
// The event is a webhook `issues closed` delivery (or the hub's own close). The check reads the epic live in one GraphQL call: its state, its labels, and the `closer` of its newest ClosedEvent.
// A `closer` that is a pull request means GitHub closed it from a merge; an owner's close and the hub's `close-epic` (which needs a passed verify run) have no closer and stay closed.
// A closed epic of that kind reopens through the hub's `gh` with one comment that names the PR. No test reaches `gh`, git or T3.
import { describe, expect, it, vi } from 'vitest'
import { createEpicClosedUnverified } from '../../../packages/hub/src/epic-closed-unverified.ts'
import { createHubGithub } from '../../../packages/hub/src/github.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { healRig } from '../../helpers/hub-heal-rig.ts'
import { REPO } from '../../helpers/runtime-fixtures.ts'

const EPIC = 9
const COMMENT = (n: number): string =>
  `Reopened by the hub's self-heal: PR #${n} merged and GitHub closed this epic from its closing keyword, but no epic verification run passed. The epic closes after a passed verification run, or when the owner closes it by hand.`

interface Read {
  state?: 'OPEN' | 'CLOSED'
  labels?: string[]
  /** The newest ClosedEvent's closer: a merged PR (default #7 of REPO), a commit, or null for a close by hand or by the hub. */
  closer?: { __typename: 'PullRequest'; number: number; repository: { nameWithOwner: string } } | { __typename: 'Commit' } | null
}

const read = (over: Read = {}): string =>
  JSON.stringify({
    data: {
      repository: {
        issue: {
          state: over.state ?? 'CLOSED',
          labels: { nodes: (over.labels ?? ['epic']).map((name) => ({ name })) },
          timelineItems: { nodes: [{ closer: over.closer === undefined ? { __typename: 'PullRequest', number: 7, repository: { nameWithOwner: REPO } } : over.closer }] },
        },
      },
    },
  })

async function rig(over: Read & { holds?: boolean; fail?: boolean } = {}) {
  const heal = await healRig()
  const calls: string[][] = []
  const gh = {
    run: async (args: string[]) => {
      calls.push([...args])
      if (args[0] === 'api' && args[1] === 'graphql') {
        if (over.fail === true) throw new Error('graphql 502')
        return { stdout: read(over), stderr: '' }
      }
      return { stdout: '', stderr: '' }
    },
  }
  const check = createEpicClosedUnverified({ heal: heal.heal, gh, ...(over.holds === undefined ? {} : { holds: async () => over.holds as boolean }), warn: (m) => void heal.warns.push(m) })
  const writes = (): string[][] => calls.filter((c) => c[0] !== 'api')
  return { heal, calls, check, writes }
}

describe('epic-closed-unverified (docketship#4885)', () => {
  it('reopens an epic a merged PR closed, with exactly one comment that names the PR', async () => {
    const r = await rig()
    await r.check.onStoryClosed({ repo: REPO, number: EPIC })
    expect(r.writes()).toEqual([['issue', 'reopen', String(EPIC), '--repo', REPO, '--comment', COMMENT(7)]])
    const heals = await r.heal.heals('epic-closed-unverified')
    expect(heals).toHaveLength(1)
    expect(heals[0]).toMatchObject({ threadId: `story:${REPO}#${EPIC}`, key: `pr:${REPO}#7` })
  })

  it('changes nothing on a second delivery of the same close', async () => {
    const r = await rig()
    await r.check.onStoryClosed({ repo: REPO, number: EPIC })
    await r.check.onStoryClosed({ repo: REPO, number: EPIC })
    expect(r.writes()).toHaveLength(1)
    expect(await r.heal.heals('epic-closed-unverified')).toHaveLength(1)
  })

  it('names the repo of a PR from another repo', async () => {
    const r = await rig({ closer: { __typename: 'PullRequest', number: 12, repository: { nameWithOwner: 'docketship/other' } } })
    await r.check.onStoryClosed({ repo: REPO, number: EPIC })
    const comment = r.writes()[0]?.[6] ?? ''
    expect(comment).toContain('PR docketship/other#12 merged')
  })

  it.each([
    ['an epic the owner or the hub closed (no closer): a passed verify run closes through the hub, a hand close through the page', { closer: null }],
    ['an epic a commit closed', { closer: { __typename: 'Commit' as const } }],
    ['a story that is not an epic', { labels: ['bug'] }],
    ['an epic that is open again', { state: 'OPEN' as const }],
  ])('leaves %s alone', async (_name, over) => {
    const r = await rig(over)
    await r.check.onStoryClosed({ repo: REPO, number: EPIC })
    expect(r.writes()).toEqual([])
    expect(await r.heal.heals('epic-closed-unverified')).toEqual([])
  })

  it('makes no gh call while the hub does not hold the github lease', async () => {
    const r = await rig({ holds: false })
    await r.check.onStoryClosed({ repo: REPO, number: EPIC })
    expect(r.calls).toEqual([])
  })

  it('logs and does not throw when the read fails', async () => {
    const r = await rig({ fail: true })
    await r.check.onStoryClosed({ repo: REPO, number: EPIC })
    expect(r.writes()).toEqual([])
    expect(r.heal.warns.some((m) => m.includes('epic-closed-unverified') && m.includes('graphql 502'))).toBe(true)
  })

  it('never merges or closes anything and never edits a body', async () => {
    const r = await rig()
    await r.check.onStoryClosed({ repo: REPO, number: EPIC })
    expect(r.calls.map((c) => c.slice(0, 2).join(' '))).toEqual(['api graphql', 'issue reopen'])
  })

  it('reopens through a webhook `issues closed` delivery', async () => {
    const r = await rig()
    const github = createHubGithub({ store: createMemoryStateStore(), repos: [REPO], onIssueClosed: (story) => r.check.onStoryClosed(story) })
    await github.applyDelivery({
      type: 'delivery', id: 'd-epic-closed', repo: REPO, event: 'issues', updatedAt: '2026-11-29T12:00:00Z',
      state: { action: 'closed', issue: { number: EPIC, title: 'Epic 9', state: 'closed', state_reason: 'completed', body: '', labels: [{ name: 'epic' }], updated_at: '2026-11-29T12:00:00Z' } },
    })
    await vi.waitFor(() => expect(r.writes()).toHaveLength(1))
  })
})
