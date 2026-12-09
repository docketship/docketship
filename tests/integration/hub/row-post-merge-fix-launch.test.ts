// docketship#4678: the hub starts the post-merge fix thread through the real `thread-on-this` verb. A closed story that still asks the parked post-merge question takes the verb
// with `autostart: true` and the fix text, and the thread's first message holds that text.
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type LedgerSnapshot } from '../../../src/core/model.js'
import type { MirrorPr } from '../../../src/github-mirror/types.js'
import { postMergeFixText, postMergeQuestion } from '../../../src/core/park-question.js'
import { stopRigs, auth, issue, rig, verb, REPO } from '../../helpers/hub-rig.js'

afterEach(stopRigs)

const SHA = 'c0ffee1234567890c0ffee1234567890c0ffee12'
const question = postMergeQuestion({ repo: REPO, pr: 50, sha: SHA, what: '3 failed runs' })
const record = (value: string | null): AutomationRecord => ({ threadId: `pr:${REPO}#50`, rule: 'post-merge', key: SHA, value, at: '2026-11-06T09:30:00.000Z' })

describe('rows/{id}:thread-on-this on a closed story parked with the post-merge question', () => {
  it('starts one thread whose first message holds the fix text', async () => {
    const closed = {
      ...issue(7),
      state: 'closed' as const,
      stateReason: 'completed' as const,
      closedAt: '2026-11-06T09:00:00Z',
      labels: [{ name: 'story', color: '0e8a16' }, { name: 'needs-decision', color: 'd93f0b' }],
      body: `About 7.\n\n## Done when\n- [x] it works (7)\n\n## Parked\n\n- ${question.text}\n  <!-- docketship:park ${question.id} -->\n`,
    }
    const ledger: LedgerSnapshot = { launches: [], adopted: {}, snoozes: [], automation: [record(null), record('failed'), record('escalated')] }
    const r = await rig({ issues: [closed], hubOver: { rows: { now: () => new Date('2026-11-06T12:00:00.000Z'), ledger: () => ledger } } })
    const text = postMergeFixText({ repo: REPO, pr: 50, sha: SHA, what: '3 failed runs' })
    const res = await verb(r, 7, 'thread-on-this', { autostart: true, text })
    expect(res.status).toBe(200)
    const launches = r.machines.beta?.launches ?? []
    expect(launches).toHaveLength(1)
    expect(launches[0]?.brief).toContain(`merge commit \`${SHA}\``)
    expect(launches[0]?.brief).toContain('do not revert the merge')
    // docketship#4783: a fix PR that closes the closed story reads closing-closed and never merges, so the first message rules out both links, the keyword and the branch name.
    expect(launches[0]?.brief).toContain(`write no closing keyword (\`Closes\`, \`Fixes\`, \`Resolves\`) in its body for the story ${REPO}#50 closed: link that story with \`Refs #N\``)
    expect(launches[0]?.brief).toContain('Name the new branch `fix/<slug>`, never `story/…`')
  })
})

// docketship#4783: the PR the message asks for links no closing story, so the merge lane can take it.
describe('the post-merge fix PR on the hub\'s rows (docketship#4783)', () => {
  const closed = { ...issue(7), state: 'closed' as const, stateReason: 'completed' as const, closedAt: '2026-11-06T09:00:00Z' }
  const fixPr = (body: string, closingIssues: number[]): MirrorPr => ({
    number: 91, title: 'fix: the post-merge check', state: 'open', draft: false, headSha: SHA, headRef: 'fix/post-merge-check', baseRef: 'develop', updatedAt: '2026-11-06T11:00:00Z', labels: [], checks: 'success',
    ext: { url: `https://github.com/${REPO}/pull/91`, mergeable: 'MERGEABLE', closingIssues, body, reviewDecision: null, files: [], filesTruncated: false },
  })
  const prRow = async (pr: MirrorPr): Promise<{ closes?: string[]; state: { facts: { kind: string } } }> => {
    const r = await rig({ issues: [closed], prs: [pr], policy: { [REPO]: { ...DEFAULT_REPO_POLICY, risk: 'low', autoMerge: true } } })
    const res = await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(`pr:${REPO}#91`)}`, { headers: auth })
    expect(res.status).toBe(200)
    return (await res.json()) as { closes?: string[]; state: { facts: { kind: string } } }
  }

  it('derives no closing story from a fix/ branch with `Refs #N` for a closed story, and reads auto', async () => {
    const row = await prRow(fixPr('Refs #7', []))
    expect(row.closes ?? []).toEqual([])
    expect(row.state.facts.kind).toBe('auto')
  })

  it('reads closing-closed when the same PR closes the closed story', async () => {
    const row = await prRow(fixPr('Closes #7', [7]))
    expect(row.closes).toEqual([`${REPO}#7`])
    expect(row.state.facts.kind).toBe('closing-closed')
  })
})
