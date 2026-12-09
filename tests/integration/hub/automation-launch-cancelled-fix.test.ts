// docketship#3260: the hub's launch pass sends one more Fix to a red PR whose Fix run T3 cancelled, once `settle-cancelled` has settled that thread and the head has not moved.
// No test spawns `gh` or reaches T3; the runners are injected.
import { describe, expect, it } from 'vitest'
import { withRowFeed } from '../../helpers/hub-row-feed.js'
import { createLaunchRunner } from '../../../packages/hub/src/automation-launch.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type RepoPolicy } from '../../../src/core/model.js'
import { threadIdFor } from '../../../src/core/work.js'
import { createEffectClaims } from '../../../src/state/effect-claims.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { issueFacts, prSnapshot, threadFacts } from '../../helpers/row-feed.js'

const NOW = new Date('2026-10-09T12:00:00.000Z')
const SENT = '2026-10-09T09:00:00.000Z'
const REPO = 'acme/widgets'
const prKey = `pr:${REPO}#50` as const
const SHA = 'sha-1-a'
const THREAD = threadIdFor(prKey, '00000000-0000-0000-0000-000000000001')
const AUTOSTART: Partial<RepoPolicy> = { autostart: { max: 3, labels: ['approved'] } }

const sentFix = { rule: 'fix', threadId: prKey, key: SHA, value: null, at: SENT } as AutomationRecord
const stop = { rule: 'stop-request', threadId: THREAD, key: 'r1', value: 'example-owner', status: 'sent', at: SENT } as AutomationRecord
const cancelled = threadFacts(THREAD, { createdAt: SENT, settledAt: '2026-10-09T09:10:00.000Z', runs: [{ status: 'cancelled', ordinal: 1, requestedAt: SENT, runId: 'r1' }], messages: [] })

function rig(seed: AutomationRecord[]) {
  const automation: AutomationRecord[] = [...seed]
  const launches: Array<{ key: string; op: string }> = []
  let ids = 0
  const runner = createLaunchRunner({
    sources: withRowFeed({
      github: () => ({
        issues: [issueFacts(REPO, 1, { labels: ['approved'], closingPrs: [{ repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }] })],
        prs: [prSnapshot(REPO, 50, { checks: 'failure', headSha: SHA, closes: [`story:${REPO}#1`] })],
        envs: [],
        problem: null,
      }),
      threads: () => [cancelled],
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
      launches.push({ key, op })
      return { queued: false }
    },
    admits: async () => undefined,
    startNow: async () => undefined,
    effects: createEffectClaims({ store: createMemoryStateStore(), holder: 'hub', warn: () => undefined, now: () => NOW }),
    machine: 'beta',
    maxThreads: 4,
    now: () => NOW,
    automation: { record: async (_id, record) => void automation.push(record), mark: async () => undefined },
    newId: () => `id-${(ids += 1)}`,
    warn: () => undefined,
  })
  const fixes = () => launches.filter((entry) => entry.key === prKey && entry.op === 'fix')
  return { runner, fixes, automation }
}

describe('a red PR whose Fix run was cancelled and settled', () => {
  it('sends one more Fix on the same head sha, recorded as the relaunch', async () => {
    const r = rig([sentFix])
    for (let pass = 0; pass < 3; pass += 1) await r.runner.pass()
    expect(r.fixes()).toHaveLength(1)
    expect(r.automation.filter((a) => a.rule === 'fix-relaunch')).toEqual([expect.objectContaining({ threadId: prKey, key: SHA })])
  })

  it('sends none when a docketship Stop asked for the cancel', async () => {
    const r = rig([sentFix, stop])
    for (let pass = 0; pass < 3; pass += 1) await r.runner.pass()
    expect(r.fixes()).toEqual([])
  })
})
