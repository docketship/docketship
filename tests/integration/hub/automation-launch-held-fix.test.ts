// A red PR whose Fix claim is already held (an earlier send, or one in flight) gets no admission and no send on later passes.
// Live loop, 2026-11-20: `pr:acme/app#2335` logged an accepted autostart `fix` every 5 s, all of them admission dry-runs (HTTP 200, no thread) run before the claim found the effect held.
// No test spawns `gh` or reaches T3; the runners are injected.
import { afterEach, describe, expect, it } from 'vitest'
import { withRowFeed } from '../../helpers/hub-row-feed.js'
import { createLaunchRunner } from '../../../packages/hub/src/automation-launch.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type RepoPolicy } from '../../../src/core/model.js'
import { createEffectClaims } from '../../../src/state/effect-claims.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { issueFacts, prSnapshot, threadFacts } from '../../helpers/row-feed.js'
import { FIX_NEW_PR_WAIT_MS } from '../../../src/launch/autostart.js'
import type { AgentLinkThread } from '@docketship/contracts'
import { createJournal, createNodeJournalFiles } from '../../../packages/hub/src/journal.ts'
import { createJournalWriters } from '../../../packages/hub/src/journal-writers.ts'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const NOW = new Date('2026-10-09T12:00:00.000Z')
const REPO = 'acme/widgets'
const prKey = `pr:${REPO}#50`
const SHA = 'sha-1-a'
const AUTOSTART: Partial<RepoPolicy> = { autostart: { max: 3, labels: ['approved'] } }

function rig(prOver: Record<string, unknown> = {}, threads: unknown[] = []) {
  const automation: AutomationRecord[] = []
  const calls = { launch: [] as Array<{ key: string; op: string }>, admits: [] as Array<{ key: string; op: string }> }
  let ids = 0
  const effects = createEffectClaims({ store: createMemoryStateStore(), holder: 'hub', warn: () => undefined, now: () => NOW })
  const runner = createLaunchRunner({
    sources: withRowFeed({
      github: () => ({
        issues: [issueFacts(REPO, 1, { labels: ['approved'], closingPrs: [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }] })],
        prs: [prSnapshot(REPO, 50, { checks: 'failure', headSha: SHA, closes: [`story:${REPO}#1`], ...prOver })],
        envs: [],
        problem: null,
      }),
      threads: () => threads as never,
      ledger: () => ({ launches: [], snoozes: [], automation: [...automation], adopted: {} }),
      policy: () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, ...AUTOSTART } } }) as never,
      startQueue: () => [],
      autostartRepos: () => null,
      disabledRepos: () => [],
      threadLimitPrefs: () => ({}),
      autostartLaunches: () => [],
      settle: async () => undefined,
    }, () => NOW),
    holds: async () => true,
    launch: async (key, op) => {
      calls.launch.push({ key, op })
      return { queued: false }
    },
    admits: async (key, op) => void calls.admits.push({ key, op }),
    startNow: async () => undefined,
    effects,
    machine: 'beta',
    maxThreads: 4,
    now: () => NOW,
    automation: { record: async (_id, record) => void automation.push(record), mark: async () => undefined },
    newId: () => `id-${(ids += 1)}`,
    warn: () => undefined,
  })
  return { runner, calls, automation, effects }
}

const fixOf = (list: Array<{ key: string; op: string }>) => list.filter((entry) => entry.key === prKey && entry.op === 'fix')

describe('a red PR whose Fix claim is held', () => {
  it('sends the Fix once on a free claim, and no later pass admits or sends another', async () => {
    const r = rig()
    for (let pass = 0; pass < 4; pass += 1) await r.runner.pass()
    expect(fixOf(r.calls.launch)).toHaveLength(1)
    expect(fixOf(r.calls.admits)).toHaveLength(1)
  })

  it('runs no admission and no send while a Fix claim on the head sha is held, pass after pass', async () => {
    const r = rig()
    const held = await r.effects.claim({ subject: prKey, kind: 'fix', instance: SHA })
    expect(held.claimed).toBe(true)
    for (let pass = 0; pass < 4; pass += 1) await r.runner.pass()
    expect(fixOf(r.calls.admits)).toEqual([])
    expect(fixOf(r.calls.launch)).toEqual([])
    expect(r.automation.filter((a) => a.rule === 'fix')).toEqual([])
  })

  it('runs no admission and no send while the held Fix claim is confirmed done', async () => {
    const r = rig()
    const held = await r.effects.claim({ subject: prKey, kind: 'fix', instance: SHA })
    if (!held.claimed) throw new Error('the claim was not taken')
    expect(await r.effects.confirm(held.claim, { done: NOW.toISOString() })).toBe('ok')
    for (let pass = 0; pass < 4; pass += 1) await r.runner.pass()
    expect(fixOf(r.calls.admits)).toEqual([])
    expect(fixOf(r.calls.launch)).toEqual([])
  })

  it('sends one Fix on the first pass after the claim is released', async () => {
    const r = rig()
    const held = await r.effects.claim({ subject: prKey, kind: 'fix', instance: SHA })
    if (!held.claimed) throw new Error('the claim was not taken')
    await r.runner.pass()
    expect(fixOf(r.calls.launch)).toEqual([])
    await r.effects.release(held.claim)
    await r.runner.pass()
    await r.runner.pass()
    expect(fixOf(r.calls.launch)).toHaveLength(1)
  })
})

// docketship#2: a PR 44 s old got a Fix beside the author thread that had just opened it, because that thread had not linked the PR yet and its recorded branch (`prod`) matched no head ref.
describe('a red PR the author thread has just opened', () => {
  const author = () => [threadFacts('author-1', { branch: 'prod', pullRequests: [] })]
  const opened = (agoMs: number) => ({ createdAt: new Date(NOW.getTime() - agoMs).toISOString() })

  it('gets no Fix and no fix record while it is 44 s old, beside a live thread whose branch is not the head ref and whose pullRequests is empty', async () => {
    const r = rig(opened(44_000), author())
    for (let pass = 0; pass < 3; pass += 1) await r.runner.pass()
    expect(fixOf(r.calls.launch)).toEqual([])
    expect(r.automation.filter((a) => a.rule === 'fix')).toEqual([])
  })

  // docketship#67: of 292 PRs measured, 285 were linked within 2 minutes of opening and 286 within 10.
  it('waits 2 minutes: no Fix at 1 minute 59 seconds, one Fix at 2 minutes 1 second', async () => {
    const young = rig(opened(119_000), author())
    await young.runner.pass()
    expect(fixOf(young.calls.launch)).toEqual([])
    const aged = rig(opened(121_000), author())
    await aged.runner.pass()
    expect(fixOf(aged.calls.launch)).toHaveLength(1)
  })

  it('gets one Fix once it is older than FIX_NEW_PR_WAIT_MS', async () => {
    const r = rig(opened(FIX_NEW_PR_WAIT_MS + 1_000), author())
    await r.runner.pass()
    expect(fixOf(r.calls.launch)).toHaveLength(1)
  })
})

// docketship#67: FIX_NEW_PR_WAIT_MS is a guess until the hub stores how long an author thread takes to link its PR. The journal's inbound writer records the PR-open time and the first-link time.
describe('an author thread links its pull request (docketship#67)', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })
  const OPENED = '2026-10-09T11:49:00.000Z'
  const THREAD = 'author-1'
  const thread = (pullRequests: AgentLinkThread['pullRequests']): AgentLinkThread => ({
    threadId: THREAD, title: 't', projectId: null, createdAt: OPENED, updatedAt: OPENED, settledAt: null, archivedAt: null, deletedAt: null, branch: 'prod', worktreePath: null, parentThreadId: null,
    runs: [], messages: [], openUserInput: null, subagents: [], modelSelection: null, pullRequests,
  }) as AgentLinkThread
  function journalRig(prOpenedAt: (repo: string, number: number) => string | undefined = () => OPENED) {
    const dir = mkdtempSync(join(tmpdir(), 'held-fix-link-'))
    dirs.push(dir)
    let n = 0
    const journal = createJournal({ store: createMemoryStateStore(), files: createNodeJournalFiles(dir), now: () => NOW, newId: () => `ev-${++n}` })
    const writers = createJournalWriters({
      journal, now: () => NOW, warn: () => undefined, subjectOf: () => `story:${REPO}#1`, inputsOf: () => ({ digest: null }), prOpenedAt,
    })
    return { journal, writers }
  }
  const link = { repo: REPO, number: 50, source: 'agent' as const }

  it('stores the PR-open time, the first-link time and their gap when the thread first reports the link', async () => {
    const r = journalRig()
    await r.writers.inbound('beta', thread([]), thread([link]))
    expect(await r.journal.readThread(THREAD)).toMatchObject([
      { kind: 't3.pr-link', source: 't3', outcome: 'linked', subject: prKey, output: { repo: REPO, number: 50, linkSource: 'agent', prOpenedAt: OPENED, linkedAt: NOW.toISOString(), delayMs: 11 * 60_000 } },
    ])
  })

  it('writes the link once: a later report that still holds it, and a branch-source link, write nothing', async () => {
    const r = journalRig()
    await r.writers.inbound('beta', thread([]), thread([link]))
    await r.writers.inbound('beta', thread([link]), thread([link]))
    await r.writers.inbound('beta', thread([link]), thread([link, { repo: REPO, number: 51, source: 'branch' }]))
    expect((await r.journal.readThread(THREAD)).map((e) => e.kind)).toEqual(['t3.pr-link'])
  })

  it('stores the link with a null open time and a null gap when the mirror does not hold the PR', async () => {
    const r = journalRig(() => undefined)
    await r.writers.inbound('beta', thread([]), thread([link]))
    expect(await r.journal.readThread(THREAD)).toMatchObject([{ kind: 't3.pr-link', output: { prOpenedAt: null, delayMs: null, linkedAt: NOW.toISOString() } }])
  })

  it('serve.ts hands the journal writers the PR-open time the hold reads', () => {
    expect(readFileSync(new URL('../../../packages/hub/src/serve.ts', import.meta.url), 'utf8')).toMatch(/prOpenedAt: \(repo, number\) => github\.snapshotRead\.pr/)
  })
})
