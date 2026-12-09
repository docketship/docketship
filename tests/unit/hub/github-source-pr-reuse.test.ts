// docketship#2873: the hub's page-rows compute reuses a page row whose inputs are the same objects as the compute before. `snapshot()` copied every PR on each call to attach
// its reviewed sha, so no PR row could be reused. A PR keeps its object while its work graph entry and its reviewed sha are the same.
import { describe, expect, it } from 'vitest'
import { createGithubSource } from '../../../packages/hub/src/github-read/github-source.js'
import { graphFromMirror, workFromMirror } from '../../../src/github-mirror/adapters/picker.js'
import type { MirrorIssue, MirrorMeta, MirrorPr } from '../../../src/github-mirror/types.js'

const REPO = 'acme/app'
const META: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: null }
const NOW = new Date('2026-11-10T12:00:00.000Z')
const issue = (number: number): MirrorIssue => ({
  number, title: `Story ${number}`, state: 'open', stateReason: null, body: `About ${number}.\n\n## Done when\n- [ ] it works\n`, url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: '2026-11-04T08:00:00Z', createdAt: '2026-11-01T08:00:00Z', labels: [{ name: 'story', color: '0e8a16' }], comments: [],
})
const pr = (number: number, closes: number[] = []): MirrorPr => ({
  number, title: `feat: ${number}`, state: 'open', draft: false, baseRef: 'develop', headRef: `story/${number}-x`, headSha: String(number).repeat(40).slice(0, 40), updatedAt: '2026-11-04T09:00:00Z', labels: [], checks: 'success',
  ext: { url: `https://github.com/${REPO}/pull/${number}`, mergeable: 'MERGEABLE', closingIssues: closes, body: '', reviewDecision: null, files: [], filesTruncated: false, author: 'dana-dev', authorIsBot: false },
})

describe('github source PR objects (#2873)', () => {
  it('returns the same PR objects on a second snapshot with the same work graph and reviewed shas', () => {
    const graph = graphFromMirror(META, [])
    const work = workFromMirror(META, [pr(40), pr(41)]).work
    const source = createGithubSource({ graphs: () => [{ repo: REPO, graph }], prWork: () => [work], reviewedSha: () => null, now: () => NOW })
    const first = source.snapshot()
    const second = source.snapshot()
    expect(first.prs).toHaveLength(2)
    expect(second.prs[0]).toBe(first.prs[0])
    expect(second.prs[1]).toBe(first.prs[1])
  })

  it('returns a new object for the PR whose reviewed sha changed, and keeps the other', () => {
    const graph = graphFromMirror(META, [])
    const work = workFromMirror(META, [pr(40), pr(41)]).work
    const reviewed = new Map<string, string>()
    const source = createGithubSource({ graphs: () => [{ repo: REPO, graph }], prWork: () => [work], reviewedSha: (key) => reviewed.get(key) ?? null, now: () => NOW })
    const first = source.snapshot()
    reviewed.set(`pr:${REPO}#41`, 'b'.repeat(40))
    const second = source.snapshot()
    const byKey = new Map(second.prs.map((p) => [p.key, p]))
    expect(byKey.get(`pr:${REPO}#40`)).toBe(first.prs.find((p) => p.key === `pr:${REPO}#40`))
    expect(byKey.get(`pr:${REPO}#41`)).not.toBe(first.prs.find((p) => p.key === `pr:${REPO}#41`))
    expect(byKey.get(`pr:${REPO}#41`)?.reviewedSha).toBe('b'.repeat(40))
  })

  it('keeps the copy of an issue that a PR-side closer extended, while the closer is the same', () => {
    const graph = graphFromMirror(META, [issue(7), issue(8)])
    const work = workFromMirror(META, [pr(40, [7])]).work
    const source = createGithubSource({ graphs: () => [{ repo: REPO, graph }], prWork: () => [work], reviewedSha: () => null, now: () => NOW })
    const first = source.snapshot()
    const seven = first.issues.find((i) => i.number === 7)
    expect(seven?.closingPrs.map((p) => p.number)).toEqual([40])
    const second = source.snapshot()
    expect(second.issues.find((i) => i.number === 7)).toBe(seven)
    expect(second.issues.find((i) => i.number === 8)).toBe(first.issues.find((i) => i.number === 8))
  })
})
