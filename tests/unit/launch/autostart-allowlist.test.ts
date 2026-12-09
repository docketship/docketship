// docketship autostart-allowlist: the pure gate, and the proof that an unset list changes nothing.
import { describe, expect, it } from 'vitest'
import { storyFacts } from '../../helpers/story-oracle.js'
import { DEFAULT_REPO_POLICY, type IssueFacts, type Row } from '../../../src/core/model.js'
import { listedAutostart } from '../../../src/launch/autostart.js'
import { pickAutostarts } from '../../helpers/pick-autostarts.js'
import { AUTOSTART_REPOS_KEY, parseAutostartRepos } from '../../../src/state/prefs-store.js'

const NOW = new Date('2026-10-25T00:00:00Z')
const A = 'o/a'
const B = 'o/b'
const POLICY = { autostart: { labels: ['agent-ready'], max: 2 } }

function issue(repo: string, number: number, createdAt: string): IssueFacts {
  return {
    key: `story:${repo}#${number}`, repo, number, kind: 'story', title: `story ${number}`, url: `https://github.com/${repo}/issues/${number}`, state: 'open', stateReason: null,
    createdAt, updatedAt: createdAt, closedAt: null, labels: ['agent-ready'], marker: null, after: [], blockedBy: [], markerRefs: [],
    hasDoneWhen: true, lint: [], parked: [], questions: [], reviewItems: [], children: [], epic: null, dataFindings: [], closingPrs: [], ...{},
  } as IssueFacts
}

function rowOf(facts: IssueFacts): Row {
  return {
    key: facts.key, kind: 'story', repo: facts.repo, title: facts.title, url: facts.url,
    state: { kind: 'idle', t3: 'ok', facts: storyFacts(facts, DEFAULT_REPO_POLICY, NOW).disposition },
    presentation: { section: 'ready', primary: 'start', actions: [] }, annotations: { stale: null, new: false }, hidden: false,
  } as unknown as Row
}

// B's story is older than A's, and A comes first in row order.
const issues = [issue(A, 1, '2026-10-05T00:00:00Z'), issue(B, 2, '2026-10-01T00:00:00Z'), issue(A, 3, '2026-10-03T00:00:00Z')]
const base = { rows: issues.map(rowOf), issues, maxThreads: 4, queued: () => false, now: NOW }

describe('autostart:repos parsing', () => {
  it('reads an unset value as null, a malformed value as an empty list (nothing starts), and a JSON array of strings as the list', () => {
    expect(AUTOSTART_REPOS_KEY).toBe('autostart:repos')
    expect(parseAutostartRepos(undefined)).toBeNull()
    expect(parseAutostartRepos('{not json')).toEqual([])
    expect(parseAutostartRepos('[1]')).toEqual([])
    expect(parseAutostartRepos('[]')).toEqual([])
    expect(parseAutostartRepos('["o/a","o/b"]')).toEqual(['o/a', 'o/b'])
  })
})

describe('listedAutostart', () => {
  it('leaves policy unchanged with the list unset', () => {
    expect(listedAutostart(POLICY.autostart, null, A)).toEqual({ autostart: POLICY.autostart, rank: 0 })
    expect(listedAutostart(undefined, null, A)).toEqual({ autostart: null, rank: 0 })
  })
  it('gives null to an unlisted repo and rank by position to a listed one, any letter case', () => {
    expect(listedAutostart(POLICY.autostart, [B], A).autostart).toBeNull()
    expect(listedAutostart(POLICY.autostart, [B, A], 'O/A')).toEqual({ autostart: POLICY.autostart, rank: 1 })
  })
  it('defaults a listed repo with no policy autostart to max 1 and the approved label', () => {
    expect(listedAutostart(undefined, [A], A).autostart).toEqual({ max: 1, labels: ['approved'] })
  })
})

describe('pickAutostarts with autostart:repos unset', () => {
  it('picks the same stories in the same order as today: policy-gated, oldest first across repos', () => {
    const today = pickAutostarts({ ...base, policyOf: () => POLICY })
    expect(today).toEqual([`story:${B}#2`, `story:${A}#3`, `story:${A}#1`])
    const viaGate = pickAutostarts({ ...base, policyOf: (repo) => ({ autostart: listedAutostart(POLICY.autostart, null, repo).autostart }), rankOf: (repo) => listedAutostart(POLICY.autostart, null, repo).rank })
    expect(viaGate).toEqual(today)
  })
  it('with a rank, sorts by rank before age and before the slot budget cuts', () => {
    const ranked = pickAutostarts({ ...base, policyOf: () => POLICY, rankOf: (repo) => (repo === A ? 0 : 1), slotBudget: 1 })
    expect(ranked).toEqual([`story:${A}#3`])
  })
})
