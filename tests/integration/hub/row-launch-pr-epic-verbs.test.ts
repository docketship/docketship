// docketship#2273, ported from the bridge's action-route tests for approve (#718), verify (INBOX-9), review on a PR row (INBOX-7) and fix (INBOX-8, docketship#703).
// `POST /api/rows/{id}:<verb>` sends the agent link's `launch` to a fake agent. The rig is tests/helpers/hub-rig.ts (a hub plus a fake agent); no test spawns `gh` or reaches T3.
import { withRules } from '../../helpers/rule-files.js'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.js'
import type { MirrorIssue, MirrorPr } from '../../../src/github-mirror/types.js'
import { auth, rig as edgesRig, stopRigs as stopEdgesRigs, threadOf as edgesThreadOf, type Answer, type Rig as EdgesRig, type Sent } from '../../helpers/hub-rig.js'
import { stopRigs, issue, keyOf, post, rig, verb, REPO, type Rig } from '../../helpers/hub-rig.js'

afterEach(async () => {
  await stopRigs()
  await stopEdgesRigs()
})

const ADDR = REPO.toLowerCase()
const url = (n: number): string => `https://github.com/${REPO}/issues/${n}`
const launches = (r: Rig) => r.machines.beta?.launches ?? []

const withoutLabel = (n: number, drop: string): MirrorIssue => {
  const base = issue(n)
  return { ...base, labels: base.labels.filter((l) => l.name !== drop) }
}
const epic = (n: number, children: Array<{ n: number; state: 'open' | 'closed' }>): MirrorIssue => ({
  ...issue(n), title: `Epic ${n}`, labels: [{ name: 'epic' }], parent: null,
  subIssues: children.map((c) => ({ number: c.n, title: `Story ${c.n}`, state: c.state, body: '', labels: ['story'] })),
})
const closedStory = (n: number, parent: number): MirrorIssue => ({ ...issue(n), state: 'closed', stateReason: 'completed', closedAt: '2026-11-05T08:00:00Z', parent: { number: parent, state: 'open', labels: ['epic'] } })
/** An open PR the mirror holds. The fields the mirror does not model (mergeable, review decision, closing issues) ride in `ext`, as a work read leaves them. */
const pr = (number: number, over: Partial<MirrorPr> = {}, ext: Record<string, unknown> = {}): MirrorPr => ({
  number, title: `feat: pr ${number}`, state: 'open', draft: false, headSha: `${number}`.padStart(40, 'a'), headRef: `feature/pr-${number}`, baseRef: 'develop', updatedAt: '2026-11-06T11:00:00Z', labels: [], checks: 'success',
  ext: { url: `https://github.com/${REPO}/pull/${number}`, mergeable: 'MERGEABLE', closingIssues: [], body: '', reviewDecision: null, files: [], filesTruncated: false, ...ext }, ...over,
})

describe('approve on a launch step (story #718)', () => {
  const policy = { [ADDR]: { ...DEFAULT_REPO_POLICY, storyDefault: 'proposed' } }
  const start = (): Promise<Rig> => rig({ issues: [withoutLabel(12, 'approved'), issue(7)], policy })

  it('launches one walkthrough thread on an approve? story row and runs no gh', async () => {
    const r = await start()
    const res = await verb(r, 12, 'approve')
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ key: keyOf(12) })
    expect(launches(r)).toHaveLength(1)
    expect(launches(r)[0]).toMatchObject({ kind: 'launch', launch: { subjectKey: keyOf(12), kind: 'approve' } })
  })

  it('writes a brief that has the thread explain the story inside the AskUserQuestion question text and label the issue only after James answers yes', async () => {
    const r = await start()
    await verb(r, 12, 'approve')
    // docketship#4271: the actor rule ("Claude" and "James", never "I" or "you") lives in rules/decisions.md, which the brief points to.
    const text = withRules(launches(r)[0]?.brief ?? '')
    expect(text).toContain('Approval walkthrough for story')
    expect(text).toContain('inside the AskUserQuestion question text')
    for (const part of ['What changes:', 'Why it matters:', 'Done when:', 'Risk:', 'Claude recommends:']) expect(text).toContain(part)
    expect(text).toContain(`gh api repos/${REPO}/issues/12/labels -X POST -f 'labels[]=approved'`)
    expect(text).toContain('only after James answers yes')
    expect(text).toContain('Do not add the `approved` label before James answers yes')
    expect(text).toContain('never "I" or "you"')
    expect(text).not.toContain('gh issue edit')
    expect(text).not.toContain('{{')
  })

  it('answers 409 and launches nothing on a row that does not read approve?', async () => {
    const r = await start()
    expect((await verb(r, 7, 'approve')).status).toBe(409)
    expect(launches(r)).toEqual([])
  })
})

describe('verify on an epic row (INBOX-9)', () => {
  const closed = (): Promise<Rig> => rig({ issues: [epic(20, [{ n: 21, state: 'closed' }, { n: 22, state: 'closed' }]), closedStory(21, 20), closedStory(22, 20)] })

  it('launches a verify thread for an epic whose stories are all closed', async () => {
    const r = await closed()
    const res = await post(r, `epic:${REPO}#20`, 'verify')
    expect(res.status).toBe(200)
    expect(launches(r)).toHaveLength(1)
    expect(launches(r)[0]).toMatchObject({ kind: 'launch', launch: { subjectKey: `epic:${REPO}#20`, kind: 'verify' } })
    expect(launches(r)[0]?.brief).toContain(url(20))
  })

  it('answers 409 and launches nothing for an epic with an open story, an epic with no stories, and a story', async () => {
    const r = await rig({ issues: [epic(20, [{ n: 21, state: 'closed' }, { n: 22, state: 'open' }]), closedStory(21, 20), { ...issue(22), parent: { number: 20, state: 'open', labels: ['epic'] } }, epic(30, []), issue(7)] })
    expect((await post(r, `epic:${REPO}#20`, 'verify')).status).toBe(409)
    expect((await post(r, `epic:${REPO}#30`, 'verify')).status).toBe(409)
    expect((await verb(r, 7, 'verify')).status).toBe(409)
    expect(launches(r)).toEqual([])
  })

  it('answers 404 for an unknown row', async () => {
    const r = await closed()
    expect((await post(r, `epic:${REPO}#999`, 'verify')).status).toBe(404)
    expect(launches(r)).toEqual([])
  })
})

describe('review on a PR row (INBOX-7)', () => {
  it('starts the review thread for a PR row in review', async () => {
    const r = await rig({ issues: [issue(7)], prs: [pr(91)], policy: { [ADDR]: { ...DEFAULT_REPO_POLICY, risk: 'some' } } })
    expect((await post(r, `pr:${REPO}#91`, 'review')).status).toBe(200)
    expect(launches(r)).toHaveLength(1)
    expect(launches(r)[0]).toMatchObject({ launch: { subjectKey: `pr:${REPO}#91`, kind: 'review' } })
    expect(launches(r)[0]?.brief).toContain(`https://github.com/${REPO}/pull/91`)
  })

  it('answers 409 for a PR row that reads merge, and launches nothing', async () => {
    const r = await rig({ issues: [issue(7)], prs: [pr(91)], policy: { [ADDR]: { ...DEFAULT_REPO_POLICY, risk: 'low' } } })
    expect((await post(r, `pr:${REPO}#91`, 'review')).status).toBe(409)
    expect(launches(r)).toEqual([])
  })
})

// ---- fix (INBOX-8 #27, docketship#703, #888): the brief text itself is tests/unit/fix-brief.test.ts; these tests drive the verb ----

const ENV_SHA = 'abcdef1234567890abcdef1234567890abcdef12'
const CHECK_RUNS = JSON.stringify({ check_runs: [{ name: 'unit tests', conclusion: 'failure', html_url: `https://github.com/${REPO}/actions/runs/11/job/1` }] })
const MERGED = JSON.stringify([{ number: 101, title: 'merged change 1', url: `https://github.com/${REPO}/pull/101` }])

/** A `gh` that answers the Fix brief's reads, and records every call. */
const fixGh = (calls: string[][], fail?: string) => ({
  async run(args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
    calls.push([...args])
    if (fail !== undefined) throw new Error(fail)
    const line = args.join(' ')
    if (/^api repos\/[^/]+\/[^/]+\/pulls\/\d+$/.test(line)) return { stdout: JSON.stringify({ head: { sha: 'prheadsha' } }), stderr: '' }
    if (line.includes('/check-runs')) return { stdout: CHECK_RUNS, stderr: '' }
    if (line.startsWith('run view 11')) return { stdout: 'failing log line', stderr: '' }
    if (line.startsWith('pr list')) return { stdout: MERGED, stderr: '' }
    throw new Error(`unexpected gh ${line}`)
  },
})
const red = (n: number, over: Partial<MirrorPr> = {}, ext: Record<string, unknown> = {}): MirrorPr => pr(n, { checks: 'failure', headRef: 'feature/widgets', ...over }, ext)

describe('fix on a PR row', () => {
  it('launches a fix thread on the PR head branch as a remote worktree, with a brief that names the conflict and the failing check', async () => {
    const calls: string[][] = []
    const r = await rig({ issues: [issue(7)], prs: [red(91, {}, { mergeable: 'CONFLICTING' })], gh: fixGh(calls) })
    const res = await post(r, `pr:${REPO}#91`, 'fix')
    expect(res.status).toBe(200)
    expect(launches(r)).toHaveLength(1)
    const sent = launches(r)[0]
    expect(sent).toMatchObject({ launch: { subjectKey: `pr:${REPO}#91`, kind: 'fix' }, worktree: { branch: 'feature/widgets', prepare: { target: { branch: 'feature/widgets', dirName: 'fix-pr-91', remote: true } } } })
    expect(sent?.brief).toContain('Head: feature/widgets')
    expect(sent?.brief).toContain('conflicts with develop')
    expect(sent?.brief).toContain(`unit tests: https://github.com/${REPO}/actions/runs/11/job/1`)
  })

  it('reads checks at press time only: no gh call before the press', async () => {
    const calls: string[][] = []
    await rig({ issues: [issue(7)], prs: [red(91)], gh: fixGh(calls) })
    expect(calls).toEqual([])
  })

  it('adds a Changes requested by review line when the PR carries that decision', async () => {
    const r = await rig({ issues: [issue(7)], prs: [red(91, {}, { reviewDecision: 'CHANGES_REQUESTED' })], gh: fixGh([]) })
    expect((await post(r, `pr:${REPO}#91`, 'fix')).status).toBe(200)
    expect(launches(r)[0]?.brief).toContain('Changes requested by review')
  })

  it('names the issue URL of the story the PR closes', async () => {
    const r = await rig({ issues: [issue(7)], prs: [red(91, {}, { closingIssues: [7] })], gh: fixGh([]) })
    expect((await post(r, `pr:${REPO}#91`, 'fix')).status).toBe(200)
    expect(launches(r)[0]?.brief).toContain(`Story: ${url(7)}`)
  })

  it('answers 409 for a second Fix press on the same PR and launches once', async () => {
    const r = await rig({ issues: [issue(7)], prs: [red(91)], gh: fixGh([]) })
    expect((await post(r, `pr:${REPO}#91`, 'fix')).status).toBe(200)
    expect((await post(r, `pr:${REPO}#91`, 'fix')).status).toBe(409)
    expect(launches(r)).toHaveLength(1)
  })

  it('answers 409 for a story row that lists no Fix, 404 for an unknown PR, and launches nothing', async () => {
    const r = await rig({ issues: [issue(7)], prs: [red(91)], gh: fixGh([]) })
    expect((await verb(r, 7, 'fix')).status).toBe(409)
    expect((await post(r, `pr:${REPO}#999`, 'fix')).status).toBe(404)
    expect(launches(r)).toEqual([])
  })

  it('answers 503 and launches nothing when the hub has no gh login for the brief', async () => {
    const r = await rig({ issues: [issue(7)], prs: [red(91)] })
    expect((await post(r, `pr:${REPO}#91`, 'fix')).status).toBe(503)
    expect(launches(r)).toEqual([])
  })

  // docketship#2273: replaces the bridge test 'Retry on a PR row whose launch failed launches Fix and leaves the retrier unused' (tests/integration/row-actions-effects.test.ts).
  // The rig is tests/helpers/hub-rig.ts, whose fake agent can fail a launch.
  it('retry after a failed Fix launch sends a second launch of kind fix for the same PR row', async () => {
    const prKey = `pr:${REPO}#91`
    const rowUrl = (e: EdgesRig): string => `${e.hub.url}/api/rows/${encodeURIComponent(prKey)}`
    const r = await edgesRig({ issues: [issue(7)], prs: [red(91)], gh: fixGh([]) })
    const beta = r.machines.beta!
    beta.answer = (): Answer => ({ error: { code: 't3-unreachable', message: 'T3 is not answering' } })
    const press = (name: string): Promise<Response> => fetch(`${rowUrl(r)}:${name}`, { method: 'POST', headers: auth, body: '{}' })
    expect((await press('fix')).status).toBe(503)
    // The hub reads the launch set on a poll, so the row lists Retry a moment after the failing press answered.
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const row = (await (await fetch(rowUrl(r), { headers: auth })).json()) as { presentation: { actions: Array<{ op: string }> } }
      if (row.presentation.actions.some((a) => a.op === 'retry')) break
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    beta.answer = (command: Sent, n: number): Answer => ({ threadId: command.threadId ?? `thr-new-${n}` })
    expect((await press('retry')).status).toBe(200)
    expect(beta.launches.map((l) => l.launch)).toEqual([{ subjectKey: prKey, kind: 'fix' }, { subjectKey: prKey, kind: 'fix' }])
  })
})

describe('fix on an env row', () => {
  const env = (gh = fixGh([])): Promise<Rig> => rig({ issues: [issue(7)], branches: [{ name: 'develop', sha: ENV_SHA, checks: 'failure' }], gh })

  it('launches a fix thread on fix/develop-<sha7> from the env sha, listing the failing checks and the merged PRs', async () => {
    const r = await env()
    expect((await post(r, `env:${REPO}@develop`, 'fix')).status).toBe(200)
    const sent = launches(r)[0]
    expect(sent).toMatchObject({ launch: { subjectKey: `env:${REPO}@develop`, kind: 'fix' }, worktree: { branch: 'fix/develop-abcdef1', prepare: { target: { branch: 'fix/develop-abcdef1', dirName: 'fix-develop-abcdef1', from: ENV_SHA } } } })
    expect(sent?.brief).toContain(`Sha: ${ENV_SHA}`)
    expect(sent?.brief).toContain(`unit tests: https://github.com/${REPO}/actions/runs/11/job/1`)
    expect(sent?.brief).toContain(`#101 merged change 1 https://github.com/${REPO}/pull/101`)
  })

  it('still launches when a gh read fails, and the brief names the error', async () => {
    const r = await env(fixGh([], 'gh: HTTP 502 bad gateway'))
    expect((await post(r, `env:${REPO}@develop`, 'fix')).status).toBe(200)
    expect(launches(r)[0]?.brief).toContain('could not read the failing checks: gh: HTTP 502 bad gateway')
  })
})

// An epic held for a data finding reads the same through `fixBrief` (tests/unit/fix-brief.test.ts); the hub's lint derives only the findings of a story (no epic, cycle, dropped blocker) from the mirror.
describe('fix on a story held for a data finding (docketship#703)', () => {
  it('launches a thread naming the finding and the issue URL, on the default fix worktree', async () => {
    const r = await rig({ issues: [issue(7), { ...issue(31), parent: null }], gh: fixGh([]) })
    expect((await verb(r, 31, 'fix')).status).toBe(200)
    expect(launches(r)).toHaveLength(1)
    const sent = launches(r)[0]
    expect(sent?.brief).toContain('no epic')
    expect(sent?.brief).toContain(url(31))
    expect(sent?.worktree?.prepare).not.toHaveProperty('target')
  })
})

// docketship#2468: the bridge's `fixerForRow` (src/app/actions.ts) launched Fix for Start, Start new and Retry on a PR or env row, because a PR or env row has no issue url for the story brief.
// The hub's `start-new` built the story start brief for those rows; its `start` and `retry` already reach Fix.
describe('start-new on a PR or env row whose thread ended errored (docketship#2468)', () => {
  const b64 = (text: string): string => Buffer.from(text).toString('base64url')
  const failedRun = { status: 'failed' as const, ordinal: 1, requestedAt: '2026-11-06T11:58:30.000Z', runId: 'run-fix' }
  /** The thread of a PR or env row: its id carries the row key, as a launch's `dk.<key>.<serial>` does. */
  const endedThread = (key: string, branch: string) => edgesThreadOf(8, 'p-beta', { threadId: `dk.${b64(key)}.0001`, title: 'Fix the row', branch, runs: [failedRun] })

  it('launches a fix thread on the PR head branch, and no story start', async () => {
    const prKey = `pr:${REPO}#91`
    const r = await edgesRig({ issues: [issue(7)], prs: [red(91)], gh: fixGh([]), betaThreads: [endedThread(prKey, 'feature/widgets')] })
    const res = await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(prKey)}:start-new`, { method: 'POST', headers: auth, body: '{}' })
    expect([res.status, res.status === 200 ? '' : await res.text()]).toEqual([200, ''])
    const sent = r.machines.beta?.launches ?? []
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ launch: { subjectKey: prKey, kind: 'fix' }, worktree: { branch: 'feature/widgets', prepare: { target: { branch: 'feature/widgets', dirName: 'fix-pr-91', remote: true } } } })
    expect(sent[0]?.brief).toContain('Head: feature/widgets')
  })

  it('launches a fix thread on fix/develop-<sha7> for a red env row', async () => {
    const envKey = `env:${REPO}@develop`
    const r = await edgesRig({ issues: [issue(7)], branches: [{ name: 'develop', sha: ENV_SHA, checks: 'failure' }], gh: fixGh([]), betaThreads: [endedThread(envKey, 'fix/develop-abcdef1')] })
    const res = await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(envKey)}:start-new`, { method: 'POST', headers: auth, body: '{}' })
    expect([res.status, res.status === 200 ? '' : await res.text()]).toEqual([200, ''])
    const sent = r.machines.beta?.launches ?? []
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ launch: { subjectKey: envKey, kind: 'fix' }, worktree: { branch: 'fix/develop-abcdef1' } })
    expect(sent[0]?.brief).toContain(`Sha: ${ENV_SHA}`)
  })
})
