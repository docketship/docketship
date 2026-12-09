// A red PR whose Fix claim is already held (an earlier send, or one in flight) gets no admission and no send on later passes.
// Live loop, 2026-11-20: `pr:acme/app#2335` logged an accepted autostart `fix` every 5 s, all of them admission dry-runs (HTTP 200, no thread) run before the claim found the effect held.
// No test spawns `gh` or reaches T3; the runners are injected.
import { describe, expect, it } from 'vitest'
import { withRowFeed } from '../../helpers/hub-row-feed.js'
import { createLaunchRunner } from '../../../packages/hub/src/automation-launch.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type RepoPolicy } from '../../../src/core/model.js'
import { createEffectClaims } from '../../../src/state/effect-claims.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { issueFacts, prSnapshot } from '../../helpers/row-feed.js'

const NOW = new Date('2026-10-09T12:00:00.000Z')
const REPO = 'acme/widgets'
const prKey = `pr:${REPO}#50`
const SHA = 'sha-1-a'
const AUTOSTART: Partial<RepoPolicy> = { autostart: { max: 3, labels: ['approved'] } }

function rig() {
  const automation: AutomationRecord[] = []
  const calls = { launch: [] as Array<{ key: string; op: string }>, admits: [] as Array<{ key: string; op: string }> }
  let ids = 0
  const effects = createEffectClaims({ store: createMemoryStateStore(), holder: 'hub', warn: () => undefined, now: () => NOW })
  const runner = createLaunchRunner({
    sources: withRowFeed({
      github: () => ({
        issues: [issueFacts(REPO, 1, { labels: ['approved'], closingPrs: [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }] })],
        prs: [prSnapshot(REPO, 50, { checks: 'failure', headSha: SHA, closes: [`story:${REPO}#1`] })],
        envs: [],
        problem: null,
      }),
      threads: () => [],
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
