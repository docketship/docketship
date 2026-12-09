// docketship#5083 (reqts/home-hierarchy.md, "Data the hub does not have yet"): the Stalled panel's kickstart buttons act through the hub instead of opening a Discuss thread, each behind the
// viewer's role (the owner check). Retry CI is the rows verb `rerun-checks` on the stalled epic's PR; Fix conflict is the rows verb `fix` on that PR; Rerun smoke and the release form of
// Retry CI are `POST /api/env:rerun-release`. The hub is real over an in-memory mirror, with a recording `gh` and a fake agent on the real link. No test touches `gh`, Redis or T3.
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.js'
import type { MirrorPr } from '../../../src/github-mirror/types.js'
import { auth, issue, post, rig, stopRigs, REPO, type Rig } from '../../helpers/hub-rig.js'

afterEach(stopRigs)

const ADDR = REPO.toLowerCase()
const HEAD = 'b'.repeat(40)
const DEVELOP = 'd'.repeat(40)
const TREE = 'e'.repeat(40)
const NEW_COMMIT = 'f'.repeat(40)
const AUTHOR = { author: 'dana-dev', authorIsBot: false }
const prKey = (n: number): string => `pr:${REPO}#${n}`
const pr = (number: number, over: { checks: MirrorPr['checks']; mergeable: string }): MirrorPr => ({
  number, title: `feat: pr ${number}`, state: 'open', draft: false, headSha: HEAD, headRef: `feature/pr-${number}`, baseRef: 'develop', updatedAt: '2026-11-06T11:00:00Z', labels: [], checks: over.checks,
  ext: { url: `https://github.com/${REPO}/pull/${number}`, mergeable: over.mergeable, closingIssues: [], body: `refs #${number - 84}`, reviewDecision: null, files: [], filesTruncated: false, ...AUTHOR },
})
const seed = { issues: [issue(7), issue(8)], policy: { [ADDR]: { ...DEFAULT_REPO_POLICY, risk: 'some' as const } } }

const GUEST = 'Re-run checks needs the maintainer role; dana-dev is a guest.'
const guest = { cachedRefusal: (op: string): string | null => (op === 'rerun-checks' || op === 'fix' ? GUEST : null), refusal: async (op: string): Promise<string | null> => (op === 'rerun-checks' || op === 'fix' ? GUEST : null) }

/** A `gh` that records each call, answers the PR read and the empty-commit writes, and lists the runs on develop's head. */
const recordingGh = (calls: string[][], runs: unknown[] = []) => ({
  async run(args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
    calls.push([...args])
    const line = args.join(' ')
    if (args[0] === 'pr' && args[1] === 'view') return { stdout: JSON.stringify({ state: 'OPEN', headRefName: 'feature/pr-91', headRefOid: HEAD, isCrossRepository: false, isDraft: false, mergeable: 'MERGEABLE', labels: [] }), stderr: '' }
    if (args[0] === 'api' && line.includes(`git/commits/${HEAD}`)) return { stdout: `${TREE}\n`, stderr: '' }
    if (args[0] === 'api' && line.includes('git/commits') && line.includes('tree=')) return { stdout: `${NEW_COMMIT}\n`, stderr: '' }
    if (args[0] === 'repo' && args[1] === 'view') return { stdout: JSON.stringify({ defaultBranchRef: { name: 'develop' } }), stderr: '' }
    if (args[0] === 'api' && args.some((a) => a.endsWith('contents/.github/docketship.yml'))) throw Object.assign(new Error('HTTP 404'), { stdout: 'HTTP/2.0 404 Not Found\r\n\r\n' })
    if (args[0] === 'run' && args[1] === 'list') return { stdout: JSON.stringify(runs), stderr: '' }
    return { stdout: '', stderr: '' }
  },
})
const writes = (calls: string[][]): string[][] => calls.filter((c) => (c[0] === 'run' && c[1] === 'rerun') || (c[0] === 'api' && (c.includes('-X') || c.includes('-f') || c.includes('-F')) && !c.includes('graphql')))

describe('Retry CI on a stalled epic (the rows verb rerun-checks on its red PR)', () => {
  it('starts fresh checks by pushing one empty commit onto the PR head branch', async () => {
    const calls: string[][] = []
    const r = await rig({ ...seed, prs: [pr(91, { checks: 'failure', mergeable: 'MERGEABLE' })], gh: recordingGh(calls) })
    const res = await post(r, prKey(91), 'rerun-checks', { headSha: HEAD })
    expect(res.status).toBe(200)
    expect(writes(calls)).toHaveLength(2)
  })

  it('answers 403 and writes nothing when the viewer lacks the role', async () => {
    const calls: string[][] = []
    const r = await rig({ ...seed, prs: [pr(91, { checks: 'failure', mergeable: 'MERGEABLE' })], gh: recordingGh(calls), rows: { roleGate: guest } })
    const res = await post(r, prKey(91), 'rerun-checks', { headSha: HEAD })
    expect(res.status).toBe(403)
    expect(((await res.json()) as { message: string }).message).toBe(GUEST)
    expect(writes(calls)).toEqual([])
  })
})

describe('Fix conflict on a stalled epic (the rows verb fix on its conflicting PR)', () => {
  const conflicting = pr(92, { checks: 'success', mergeable: 'CONFLICTING' })

  it('starts a Fix thread on the conflicting PR', async () => {
    const r = await rig({ ...seed, prs: [conflicting], gh: recordingGh([]) })
    const res = await post(r, prKey(92), 'fix', {})
    expect(res.status).toBe(200)
    expect(r.machines.beta?.launches).toHaveLength(1)
    expect(r.machines.beta?.launches[0]?.launch?.subjectKey).toBe(prKey(92))
  })

  it('answers 403 and starts no thread when the viewer lacks the role', async () => {
    const r = await rig({ ...seed, prs: [conflicting], gh: recordingGh([]), rows: { roleGate: guest } })
    const res = await post(r, prKey(92), 'fix', {})
    expect(res.status).toBe(403)
    expect(r.machines.beta?.launches).toHaveLength(0)
  })
})

describe('Rerun smoke and Retry CI on a held release (POST /api/env:rerun-release)', () => {
  const facts = (over: { ciGreen: boolean; smoke: boolean }) => ({
    repo: REPO, ciGreen: over.ciGreen, smokePassedAfterLastMerge: over.smoke, mergesAhead: 3, lastReleaseAt: null, changelog: [], compareUrl: `https://github.com/${REPO}/compare/main...develop`, headSha: DEVELOP, bugs: [],
  })
  const release = (over: { ciGreen: boolean; smoke: boolean }) => ({ facts: async () => [facts(over)], open: async () => undefined })
  const branches = [{ name: 'develop', sha: DEVELOP, checks: 'failure' as const }]
  const runs = [
    { databaseId: 31, name: 'CI', workflowName: 'CI', status: 'completed', conclusion: 'failure' },
    { databaseId: 32, name: 'staging smoke', workflowName: 'staging smoke', status: 'completed', conclusion: 'success' },
    { databaseId: 33, name: 'staging smoke', workflowName: 'staging smoke', status: 'in_progress', conclusion: '' },
  ]
  const rerun = (r: Rig, body: unknown): Promise<Response> => fetch(`${r.hub.url}/api/env:rerun-release`, { method: 'POST', headers: auth, body: JSON.stringify(body) })

  it('reruns the smoke run on develop\'s head, and no other run', async () => {
    const calls: string[][] = []
    const r = await rig({ ...seed, branches, gh: recordingGh(calls, runs), hubOver: { release: release({ ciGreen: true, smoke: false }) } })
    const res = await rerun(r, { repo: REPO, kind: 'smoke' })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { reran: number }).reran).toBe(1)
    const list = calls.find((c) => c[0] === 'run' && c[1] === 'list') ?? []
    expect(list).toEqual(expect.arrayContaining(['--repo', REPO, '--commit', DEVELOP]))
    expect(writes(calls)).toEqual([['run', 'rerun', '32', '--repo', REPO]])
  })

  it('reruns the failed jobs of develop\'s red CI for a release held by CI', async () => {
    const calls: string[][] = []
    const r = await rig({ ...seed, branches, gh: recordingGh(calls, runs), hubOver: { release: release({ ciGreen: false, smoke: false }) } })
    const res = await rerun(r, { repo: REPO, kind: 'ci' })
    expect(res.status).toBe(200)
    expect(writes(calls)).toEqual([['run', 'rerun', '31', '--failed', '--repo', REPO]])
  })

  it('answers 403 and reruns nothing when the viewer lacks the role', async () => {
    const calls: string[][] = []
    const r = await rig({ ...seed, branches, gh: recordingGh(calls, runs), hubOver: { release: release({ ciGreen: true, smoke: false }) }, rows: { roleGate: guest } })
    const res = await rerun(r, { repo: REPO, kind: 'smoke' })
    expect(res.status).toBe(403)
    expect(writes(calls)).toEqual([])
  })

  it('answers 409 and reruns nothing when the release is not held by that check', async () => {
    const calls: string[][] = []
    const r = await rig({ ...seed, branches, gh: recordingGh(calls, runs), hubOver: { release: release({ ciGreen: false, smoke: false }) } })
    const res = await rerun(r, { repo: REPO, kind: 'smoke' })
    expect(res.status).toBe(409)
    expect(writes(calls)).toEqual([])
  })

  it('answers 409 when develop has no smoke run to rerun', async () => {
    const calls: string[][] = []
    const r = await rig({ ...seed, branches, gh: recordingGh(calls, [runs[0]]), hubOver: { release: release({ ciGreen: true, smoke: false }) } })
    const res = await rerun(r, { repo: REPO, kind: 'smoke' })
    expect(res.status).toBe(409)
    expect(writes(calls)).toEqual([])
  })

  it('answers 400 to a body with no repo or an unknown kind', async () => {
    const r = await rig({ ...seed, branches, gh: recordingGh([], runs), hubOver: { release: release({ ciGreen: true, smoke: false }) } })
    expect((await rerun(r, { kind: 'smoke' })).status).toBe(400)
    expect((await rerun(r, { repo: REPO, kind: 'deploy' })).status).toBe(400)
  })
})
