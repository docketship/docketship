// docketship#2273, ported from the bridge's action-route tests for activate (INBOX-166), accept-item and file-follow-up (PICKER-35, #438) and the write-failure case of button-pending (#204).
// tests/integration/hub/row-github-verbs.test.ts holds the verbs' happy paths and the read-back. These tests cover what it leaves out: a failed write leaves the row as it was,
// activate refuses a row that is not a proposed epic, and the review-item verbs refuse an empty text. The rig is tests/helpers/hub-rig.ts with a recording `gh`.
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.js'
import type { MirrorIssue, MirrorPr } from '../../../src/github-mirror/types.js'
import { stopRigs, auth, issue, keyOf, post, rig, verb, REPO, type Rig } from '../../helpers/hub-rig.js'

afterEach(stopRigs)

const ADDR = REPO.toLowerCase()
const HEAD = 'b'.repeat(40)

/** A `gh` that records each call, answers the merger's reads, and throws `fail` on a call whose line contains `failOn`. */
const recordingGh = (calls: string[][], failOn?: string) => ({
  async run(args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
    calls.push([...args])
    const line = args.join(' ')
    if (failOn !== undefined && line.includes(failOn)) throw new Error('gh: HTTP 502')
    if (args[0] === 'pr' && args[1] === 'view') return { stdout: JSON.stringify({ state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', labels: [], headRefOid: HEAD, baseRefName: 'develop', closingIssuesReferences: [] }), stderr: '' }
    if (args[0] === 'api' && args[1] === 'graphql') return { stdout: JSON.stringify({ data: { repository: { pullRequest: { commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: { contexts: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } }] } } } } }), stderr: '' }
    if (args[0] === 'repo' && args[1] === 'view') return { stdout: JSON.stringify({ defaultBranchRef: { name: 'develop' } }), stderr: '' }
    if (args[0] === 'api' && args.some((a) => a.endsWith('contents/.github/docketship.yml'))) throw Object.assign(new Error('HTTP 404'), { stdout: 'HTTP/2.0 404 Not Found\r\n\r\n' })
    if (args[0] === 'api' && args.includes('--paginate')) return { stdout: '', stderr: '' }
    if (args[0] === 'api' && args.includes('.body')) return { stdout: 'body\n', stderr: '' }
    return { stdout: '', stderr: '' }
  },
})
/** The calls that write: everything but a read of a PR, a check, the repo or an issue's body and comments. */
const writes = (calls: string[][]): string[][] =>
  calls.filter((c) => (c[0] === 'issue') || (c[0] === 'pr' && c[1] !== 'view') || (c[0] === 'api' && (c.includes('-X') || c.includes('-f') || c.includes('-F')) && !c.includes('graphql')))

const STATUS = (json: string): string => `<!-- docketship:status ${json} -->\nStory status. Docketship keeps this comment up to date.`
const epicOf = (n: number, labels: string[]): MirrorIssue => ({ ...issue(n), title: `Epic ${n}`, labels: labels.map((name) => ({ name })), parent: null, subIssues: [] })
const prOf = (number: number): MirrorPr => ({
  number, title: `feat: pr ${number}`, state: 'open', draft: false, headSha: HEAD, headRef: `feature/pr-${number}`, baseRef: 'develop', updatedAt: '2026-11-06T11:00:00Z', labels: [], checks: 'success',
  ext: { url: `https://github.com/${REPO}/pull/${number}`, mergeable: 'MERGEABLE', closingIssues: [], body: '', reviewDecision: null, files: [], filesTruncated: false },
})
const rowOf = async (r: Rig, key: string): Promise<Record<string, unknown> & { presentation: unknown }> => {
  const res = await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(key)}`, { headers: auth })
  return (await res.json()) as never
}

describe('a GitHub write that fails leaves the row as it was (#204)', () => {
  const epic = `epic:${REPO}#6`
  const prKey = `pr:${REPO}#91`
  const cases = [
    { verb: 'activate', key: epic, failOn: 'issue edit', seed: { issues: [issue(7), epicOf(6, ['epic', 'proposed'])] } },
    { verb: 'mark-reviewed', key: prKey, failOn: '/comments', seed: { issues: [issue(7)], prs: [prOf(91)], policy: { [ADDR]: { ...DEFAULT_REPO_POLICY, risk: 'some' } } } },
    { verb: 'merge', key: prKey, failOn: 'pr merge', seed: { issues: [issue(7)], prs: [prOf(91)], policy: { [ADDR]: { ...DEFAULT_REPO_POLICY, risk: 'low' } } } },
    // docketship#2273: release, undefer, reopen and merge-now replace the bridge tests 'Release, Undefer and Reopen when gh fails' and 'Merge now ... answers 502 with the error and no row when gh fails'
    // (tests/integration/row-actions-effects.test.ts). The failing call is the write itself: the label delete, the status comment, the reopen and the merge.
    { verb: 'release', key: keyOf(7), failOn: 'labels/on-hold', seed: { issues: [{ ...issue(7), labels: [...issue(7).labels, { name: 'on-hold' }] }] } },
    { verb: 'undefer', key: keyOf(7), failOn: 'Story status: active', seed: { issues: [{ ...issue(7), comments: [{ id: 502, body: STATUS('{"status":"deferred","until":"2999-01-01"}') }] }] } },
    { verb: 'reopen', key: keyOf(7), failOn: 'issue reopen', seed: { issues: [{ ...issue(7), state: 'closed' as const, stateReason: 'completed', closedAt: '2026-11-05T08:00:00Z' }] } },
    { verb: 'merge-now', key: prKey, failOn: 'pr merge', seed: { issues: [issue(7)], prs: [prOf(91)], policy: { [ADDR]: { ...DEFAULT_REPO_POLICY, risk: 'low', autoMerge: true } } } },
  ]

  it.each(cases)('$verb answers 5xx with the gh error, tries the write once, and the next rows read shows the row unchanged with no pending overlay', async ({ verb: name, key, failOn, seed }) => {
    const calls: string[][] = []
    const r = await rig({ ...seed, gh: recordingGh(calls, failOn) })
    const before = await rowOf(r, key)
    expect((before.presentation as { actions: Array<{ op: string }> }).actions.map((a) => a.op)).toContain(name)
    const res = await post(r, key, name, { headSha: HEAD })
    expect(res.status).toBeGreaterThanOrEqual(500)
    const answer = (await res.json()) as { message: string }
    expect(answer).not.toHaveProperty('pending')
    expect(answer.message).toContain('gh: HTTP 502')
    expect(calls.filter((c) => c.join(' ').includes(failOn))).toHaveLength(1)
    const after = await rowOf(r, key)
    expect(after.presentation).toEqual(before.presentation)
    expect(after).not.toHaveProperty('pending')
  })
})

describe('activate on a row that is not a proposed epic (INBOX-166)', () => {
  it('answers 409 and makes no gh call for a story row and for an epic that is not proposed', async () => {
    const calls: string[][] = []
    const r = await rig({ issues: [issue(7), epicOf(6, ['epic'])], gh: recordingGh(calls) })
    expect((await verb(r, 7, 'activate')).status).toBe(409)
    expect((await post(r, `epic:${REPO}#6`, 'activate')).status).toBe(409)
    expect(writes(calls)).toEqual([])
  })

  it('answers 404 for an unknown row', async () => {
    const r = await rig({ issues: [issue(7), epicOf(6, ['epic', 'proposed'])], gh: recordingGh([]) })
    expect((await post(r, `epic:${REPO}#999`, 'activate')).status).toBe(404)
  })

  it('removes the proposed label, then writes the active status as a comment and never patches the body', async () => {
    const calls: string[][] = []
    const r = await rig({ issues: [issue(7), epicOf(6, ['epic', 'proposed'])], gh: recordingGh(calls) })
    expect((await post(r, `epic:${REPO}#6`, 'activate')).status).toBe(200)
    const written = writes(calls)
    expect(written[0]).toEqual(['issue', 'edit', '6', '--repo', REPO, '--remove-label', 'proposed'])
    expect(written.slice(1).flat().find((a) => a.startsWith('body='))).toContain('"status":"active"')
    expect(written.some((c) => c.includes('PATCH'))).toBe(false)
  })
})

describe('a hub with no GitHub write path', () => {
  it('answers 503 for activate and accept-item, and writes nothing', async () => {
    const r = await rig({ issues: [issue(7), epicOf(6, ['epic', 'proposed'])] })
    const res = await post(r, `epic:${REPO}#6`, 'activate')
    expect(res.status).toBe(503)
    expect(((await res.json()) as { message: string }).message).toContain('no GitHub write path')
    expect((await post(r, keyOf(7), 'accept-item', { itemText: 'x' })).status).toBe(503)
  })
})

describe('the review-item verbs refuse an empty text', () => {
  it('accept-item answers 400 for an empty itemText and makes no gh call', async () => {
    const calls: string[][] = []
    const r = await rig({ gh: recordingGh(calls) })
    expect((await post(r, keyOf(7), 'accept-item', { itemText: '' })).status).toBe(400)
    expect(writes(calls)).toEqual([])
  })

  it('file-follow-up answers 400 for an empty text and for an empty itemText, and makes no gh call', async () => {
    const calls: string[][] = []
    const r = await rig({ gh: recordingGh(calls) })
    expect((await post(r, keyOf(7), 'file-follow-up', { itemText: 'confirms the colors by eye', text: '' })).status).toBe(400)
    expect((await post(r, keyOf(7), 'file-follow-up', { itemText: '', text: 'x' })).status).toBe(400)
    expect(writes(calls)).toEqual([])
  })

  it('both answer 409 for a row that lists neither verb, and make no gh call', async () => {
    const calls: string[][] = []
    const r = await rig({ gh: recordingGh(calls) })
    expect((await post(r, keyOf(7), 'accept-item', { itemText: 'x' })).status).toBe(409)
    expect((await post(r, keyOf(7), 'file-follow-up', { itemText: 'x', text: 'y' })).status).toBe(409)
    expect(writes(calls)).toEqual([])
  })
})
