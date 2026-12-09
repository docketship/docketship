// docketship#5009: the launch class's `superseded` and `cause-cleared` repairs over a real heal rig. The launch runner is the real `createLaunchRunner`; its automation writer is the heal rig's, so the
// `heal:<invariant>` records land in the store the hub heal reads, and its `escalate` is the hub heal's. Only the ports (launch verb, agent probes, effect claims) are fakes.
import { createLaunchRunner } from '../../packages/hub/src/automation-launch.ts'
import { DEFAULT_REPO_POLICY, type IssueFacts, type LaunchRecord } from '../../src/core/model.ts'
import { createEffectClaims } from '../../src/state/effect-claims.ts'
import { createMemoryStateStore } from '../../src/state/memory-state-store.ts'
import type { HealRig } from './hub-heal-rig.ts'
import { withRowFeed } from './hub-row-feed.ts'
import { epicFacts, issueFacts, prSnapshot } from './row-feed.ts'

const LAUNCH_REPO = 'acme/widgets'
const storyOf = (n: number): string => `story:${LAUNCH_REPO}#${n}`
/** The failure text of a launch blocked on a disabled provider instance, the `config-blocked` cause that clears when the instance is enabled again. */
export const BLOCK_TEXT = 'T3 RPC call failed: Provider instance "claudeAgent_example-org" is disabled for project proj-1.'

const at = '2026-10-09T09:00:00.000Z'
const failedLaunch = (threadId: string, subjectKey: string, errorCode: LaunchRecord['errorCode'], errorText = 'it failed'): LaunchRecord => ({
  threadId, subjectKey, kind: 'start', commandId: null, attempts: 1, branch: null, args: {}, createdAt: at, attemptedAt: at, sentAt: at, step: 'thread', errorCode, errorText, dismissedAt: null,
})

/** An open epic that lists every story, as the issue graph does for stories under an epic. */
const listed = (issues: IssueFacts[]): IssueFacts[] => [...issues, epicFacts(LAUNCH_REPO, 99999, { children: issues.map((i) => ({ ref: `${i.repo.toLowerCase()}#${i.number}`, state: i.state })) })]

/** Stories 1 to `count`, each with a failed launch `thr-<n>`; `closing` gives each an open closing PR created after the launch (the `superseded` pick). */
export function failedStories(count: number, over: { code: LaunchRecord['errorCode']; text?: string; closing: boolean }) {
  const numbers = Array.from({ length: count }, (_, i) => i + 1)
  return {
    issues: numbers.map((n) => issueFacts(LAUNCH_REPO, n, over.closing ? { closingPrs: [{ repo: LAUNCH_REPO, number: 50 + n, url: `https://github.com/${LAUNCH_REPO}/pull/${50 + n}` }] } : {})),
    prs: over.closing ? numbers.map((n) => prSnapshot(LAUNCH_REPO, 50 + n, { closes: [storyOf(n)], headRef: `story/${n}-x`, createdAt: '2026-10-09T10:00:00.000Z', checks: 'pending' })) : [],
    launches: numbers.map((n) => failedLaunch(`thr-${n}`, storyOf(n), over.code, over.text)),
  }
}

export function launchHealRig(heal: HealRig, input: { issues: IssueFacts[]; prs: ReturnType<typeof prSnapshot>[]; launches: LaunchRecord[]; providers?: string[] }) {
  let ids = 0
  const launches = [...input.launches]
  const calls = { launch: [] as string[], dismissed: [] as string[] }
  const runner = createLaunchRunner({
    sources: withRowFeed({
      github: () => ({ issues: listed(input.issues), prs: input.prs, envs: [], problem: null }),
      threads: () => [],
      ledger: () => ({ ...heal.ledger.ledger(), launches: [...launches] }),
      policy: () => ({ repos: { [LAUNCH_REPO]: { ...DEFAULT_REPO_POLICY } } }) as never,
      startQueue: () => [],
      autostartRepos: () => null,
      disabledRepos: () => [],
      threadLimitPrefs: () => ({}),
      autostartLaunches: () => [],
      settle: () => heal.ledger.settle(),
    }, () => heal.clock.now),
    holds: async () => true,
    launch: async (key, op) => {
      calls.launch.push(`${key} ${op}`)
      return { queued: false }
    },
    admits: async () => undefined,
    startNow: async () => undefined,
    effects: createEffectClaims({ store: createMemoryStateStore(), holder: 'hub', warn: () => undefined, now: () => heal.clock.now }),
    machine: 'beta',
    maxThreads: 20,
    now: () => heal.clock.now,
    automation: heal.writer,
    dismissLaunch: async (subject, threadId) => {
      calls.dismissed.push(`${subject} ${threadId}`)
      const found = launches.find((l) => l.threadId === threadId)
      if (found !== undefined) found.dismissedAt = heal.clock.now.toISOString()
      return true
    },
    escalate: (repair) => heal.heal.escalate(repair),
    newId: () => `launch-${(ids += 1)}`,
    probes: { instanceEnabled: (instance) => (input.providers ?? []).includes(instance), projectResolves: () => true },
    warn: (line) => void heal.warns.push(line),
  })
  return { runner, calls }
}
