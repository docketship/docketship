// docketship#2610 (reqts/self-healing.md): `issue-stale`. A merged PR that touches a file an open issue names marks that issue's row "possibly done or obsolete: PR #N".
// The mark is a heal record on the issue's subject; the row reads it. The issue is never closed or edited. The PR's files come from a fake `gh`.
import { describe, expect, it } from 'vitest'
import { createHubGithub } from '../../../packages/hub/src/github.ts'
import { createIssueStale, type MergedPr } from '../../../packages/hub/src/issue-stale.ts'
import { staleNoteOf } from '../../../src/core/heal.js'
import type { MirrorIssue } from '../../../src/github-mirror/types.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { healRig } from '../../helpers/hub-heal-rig.js'

const REPO = 'docketship/docketship'
const issue = (number: number, body: string, extra: Partial<MirrorIssue> = {}): MirrorIssue => ({
  number, title: `issue ${number}`, state: 'open', stateReason: null, body, url: `https://github.com/${REPO}/issues/${number}`, updatedAt: '2026-11-09T00:00:00Z', labels: [], comments: [], ...extra,
})
const pr = (number: number, extra: Partial<MergedPr> = {}): MergedPr => ({ repo: REPO, number, title: `PR ${number}`, body: '', ...extra })

async function rig(issues: MirrorIssue[], files: Record<number, string[]>) {
  const r = await healRig()
  const reads: number[] = []
  const stale = createIssueStale({
    heal: r.heal,
    issues: async () => issues,
    files: async (_repo, n) => {
      reads.push(n)
      return files[n] ?? []
    },
    warn: (m) => void r.warns.push(m),
  })
  const notes = async (subject: string): Promise<string | null> => staleNoteOf(await r.records(), subject)
  return { r, stale, reads, notes }
}

describe('issue-stale: a merged PR marks the open issues that name the files it changed', () => {
  it('a PR that deletes a file named in an open issue body marks that issue possibly done or obsolete', async () => {
    const { r, stale, notes } = await rig(
      [issue(31, 'Bridge work.\n\nThe poller lives in `src/launch/bridge-poller.ts` and needs a retry.'), issue(32, 'Unrelated: change `src/page/app.tsx`.')],
      { 700: ['src/launch/bridge-poller.ts', 'tests/unit/poller.test.ts'] },
    )
    await stale.onMerged(pr(700))
    expect(await notes(`story:${REPO}#31`)).toBe('possibly done or obsolete: PR #700')
    expect(await notes(`story:${REPO}#32`)).toBeNull()
    const heals = await r.heals('issue-stale')
    expect(heals).toMatchObject([{ threadId: `story:${REPO}#31`, key: 'PR #700', rule: 'heal:issue-stale' }])
    expect(heals[0]?.value).toMatch(/No GitHub change/)
    // Never a GitHub write.
    expect(r.gh.calls).toEqual([])
  })

  it('matches a bare path as well as a backticked one, and ignores a path that only shares a directory', async () => {
    const { stale, notes } = await rig([issue(41, 'See src/core/heal.ts for it.'), issue(42, 'Only src/core/other.ts.')], { 701: ['src/core/heal.ts'] })
    await stale.onMerged(pr(701))
    expect(await notes(`story:${REPO}#41`)).toBe('possibly done or obsolete: PR #701')
    expect(await notes(`story:${REPO}#42`)).toBeNull()
  })

  it('leaves alone an issue the PR closes, an issue that is closed, and the PR itself', async () => {
    const { stale, notes } = await rig(
      [issue(51, 'Edit `src/a.ts`.'), issue(52, 'Edit `src/a.ts`.', { state: 'closed' }), issue(702, 'Edit `src/a.ts`.')],
      { 702: ['src/a.ts'] },
    )
    await stale.onMerged(pr(702, { body: 'Closes #51' }))
    expect(await notes(`story:${REPO}#51`)).toBeNull()
    expect(await notes(`story:${REPO}#52`)).toBeNull()
    expect(await notes(`story:${REPO}#702`)).toBeNull()
  })

  it('marks an issue once per day: a second merged PR the same day writes no second record', async () => {
    const { r, stale, notes } = await rig([issue(61, 'Edit `src/a.ts`.')], { 703: ['src/a.ts'], 704: ['src/a.ts'] })
    await stale.onMerged(pr(703))
    await stale.onMerged(pr(704))
    expect(await r.heals('issue-stale')).toHaveLength(1)
    expect(await notes(`story:${REPO}#61`)).toBe('possibly done or obsolete: PR #703')
  })

  it('files no story however many issues it marks', async () => {
    const many = [1, 2, 3, 4].map((n) => issue(80 + n, 'Edit `src/a.ts`.'))
    const { r, stale } = await rig(many, { 705: ['src/a.ts'] })
    await stale.onMerged(pr(705))
    expect(await r.heals('issue-stale')).toHaveLength(4)
    expect(r.gh.calls).toEqual([])
  })

  it('reads no files when no open issue names a path', async () => {
    const { stale, reads } = await rig([issue(91, 'No paths here.')], { 706: ['src/a.ts'] })
    await stale.onMerged(pr(706))
    expect(reads).toEqual([])
  })

  it('a failed file read marks nothing and logs the failure', async () => {
    const r = await healRig()
    const stale = createIssueStale({ heal: r.heal, issues: async () => [issue(95, 'Edit `src/a.ts`.')], files: async () => { throw new Error('gh: 502') }, warn: (m) => void r.warns.push(m) })
    await stale.onMerged(pr(707))
    expect(await r.heals('issue-stale')).toEqual([])
    expect(r.warns.some((w) => w.includes('502'))).toBe(true)
  })
})

describe('the hub hands a merged pull_request delivery to onMerged', () => {
  const frame = (action: string, merged: boolean): unknown => ({
    type: 'delivery', id: `d-${action}-${merged}`, repo: REPO, event: 'pull_request', pr: 710, updatedAt: '2026-11-09T12:00:00Z',
    state: { action, pull_request: { number: 710, title: 'Remove the bridge poller', state: 'closed', draft: false, merged, head: { sha: 'abc1234', ref: 'story/710' }, base: { ref: 'develop' }, updated_at: '2026-11-09T12:00:00Z', labels: [], body: 'Closes #31' } },
  })
  const build = (seen: MergedPr[]) => {
    return createHubGithub({ store: createMemoryStateStore(), repos: [REPO], onMerged: (p) => void seen.push(p) })
  }

  it('calls onMerged with the PR for a closed and merged delivery', async () => {
    const seen: MergedPr[] = []
    const github = build(seen)
    await github.applyDelivery(frame('closed', true))
    expect(seen).toEqual([{ repo: REPO, number: 710, title: 'Remove the bridge poller', body: 'Closes #31' }])
  })

  it('does not call it for a PR closed without a merge, or for another action', async () => {
    const seen: MergedPr[] = []
    const github = build(seen)
    await github.applyDelivery(frame('closed', false))
    await github.applyDelivery(frame('edited', true))
    expect(seen).toEqual([])
  })

  it('a throwing onMerged does not fail the delivery', async () => {
    const store = createMemoryStateStore()
    const logs: string[] = []
    const github = createHubGithub({ store, repos: [REPO], log: (m) => void logs.push(m), onMerged: () => { throw new Error('boom') } })
    await expect(github.applyDelivery(frame('closed', true))).resolves.toMatchObject({ applied: true })
    expect(logs.some((l) => l.includes('boom'))).toBe(true)
  })
})
