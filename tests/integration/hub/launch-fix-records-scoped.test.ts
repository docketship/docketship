// docketship#3053: a launch-rules tick after a change to one thread reads the Fix records of the red PR row that change reaches, and no other `ledger.automation` record, for the Fix picks.
// 200 stories each hold a PR with a `fix`, `fix-rerun`, `fix-base-retry` and `fix-noop-base` record (a ledger with a long Fix history). Story 2's PR reads red, and its Fix thread settled with no push.
// Each automation record is wrapped so a read of any field is counted per record, and only a read made inside the Fix picks (the Fix scan, its no-push retry and the base sight) counts: other rules walk the list by design.
import { afterEach, describe, expect, it } from 'vitest'
import { createLaunchRunner } from '../../../packages/hub/src/automation-launch.ts'
import { AutomationIndex } from '../../../src/core/source-lookup.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type LedgerSnapshot, type ThreadFacts } from '../../../src/core/model.js'
import { threadIdFor } from '../../../src/launch/ids.js'
import { createEffectClaims } from '../../../src/state/effect-claims.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { testRowFeed } from '../../helpers/hub-row-feed.js'
import { issueFacts, prSnapshot, threadFacts } from '../../helpers/row-feed.js'

const NOW = new Date('2026-10-09T12:00:00.000Z')
const REPO = 'acme/widgets'
const STORIES = 200
const storyKey = (n: number) => `story:${REPO}#${n}` as const
const prNumberOf = (n: number): number => 1000 + n
const prKey = (n: number) => `pr:${REPO}#${prNumberOf(n)}` as const
const shaOf = (n: number): string => String(n).padStart(40, '0')
const UUID = (n: number) => `cccccccc-cccc-4ccc-8ccc-${String(n).padStart(12, '0')}`
const SETTLE = 'Nothing to fix here.\n____________________\nYOU CAN SETTLE THIS ISSUE NOW.\n____________________'
/** The frames a read must sit under to count as the Fix picks': the scan and its retry in autostart.ts, and the endings and retry lookups in fix-ending.ts and fix-retry.ts. */
const FIX_PICK_FRAME = /fix-ending\.ts|fix-retry\.ts|\bfixDecisionsOf\b|\bpickFixRetries\b|\bpickBaseSights\b/
/**
 * The caller's frames as `<function> <file>` lines, read from V8's raw call sites.
 * `new Error().stack` goes through Vite's source-mapping `Error.prepareStackTrace`, which cost about 0.09 ms a read;
 * over the ~330k reads two passes make, that held the file at 30 s and past its 60 s timeout under load (docketship#4382).
 */
const callerFrames = (): string => {
  const previous = Error.prepareStackTrace
  Error.prepareStackTrace = (_error, sites) => sites.map((site) => `${site.getFunctionName() ?? ''} ${site.getFileName() ?? ''}`).join('\n')
  try {
    return String(new Error().stack ?? '')
  } finally {
    Error.prepareStackTrace = previous
  }
}

const fixRecordsOf = (n: number): Array<{ label: string; record: AutomationRecord }> => {
  const threadId = prKey(n)
  const at = '2026-10-09T11:00:00.000Z'
  return (['fix', 'fix-rerun', 'fix-base-retry', 'fix-noop-base'] as const).map((rule) => ({ label: `${rule}:${n}`, record: { threadId, rule, key: shaOf(n), value: rule === 'fix-noop-base' ? 'base-1' : null, at } }))
}

const previousLimit = Error.stackTraceLimit
afterEach(() => {
  Error.stackTraceLimit = previousLimit
})

function rig() {
  Error.stackTraceLimit = 60
  const stories = Array.from({ length: STORIES }, (_, index) => index + 1)
  const world = {
    issues: stories.map((n) => issueFacts(REPO, n, { closingPrs: [{ repo: REPO, number: prNumberOf(n), url: `https://github.com/${REPO}/pull/${prNumberOf(n)}` }] })),
    prs: stories.map((n) => prSnapshot(REPO, prNumberOf(n), { headSha: shaOf(n), closes: [storyKey(n)], checks: n === 2 ? 'failure' : 'success' })),
    threads: [
      ...stories.map((n) => threadFacts(threadIdFor(storyKey(n), UUID(n)))),
      // The Fix thread of story 2's PR: it ran after the `fix` record, settled, and pushed nothing.
      threadFacts(threadIdFor(prKey(2), UUID(2000)), {
        createdAt: '2026-10-09T11:00:30.000Z', updatedAt: '2026-10-09T11:00:30.000Z', settledAt: '2026-10-09T11:00:30.000Z',
        runs: [{ status: 'completed', ordinal: 1, requestedAt: '2026-10-09T11:00:30.000Z', runId: null }],
        messages: [{ id: 'm-fix', role: 'assistant', createdAt: '2026-10-09T11:00:30.000Z', text: SETTLE, streaming: false, createdBy: null }],
      }),
    ] as ThreadFacts[],
  }
  const reads = new Map<string, number>()
  const counted = (label: string, value: AutomationRecord): AutomationRecord =>
    new Proxy({ ...value }, {
      get: (target, key, receiver) => {
        if (typeof key === 'string' && FIX_PICK_FRAME.test(callerFrames())) reads.set(label, (reads.get(label) ?? 0) + 1)
        return Reflect.get(target, key, receiver) as AutomationRecord[keyof AutomationRecord]
      },
    })
  const automation = stories.flatMap(fixRecordsOf).map(({ label, record }) => counted(label, record))
  const index = new AutomationIndex(automation)
  const github = () => ({ issues: world.issues, prs: world.prs, envs: [], problem: null })
  const ledger = (): LedgerSnapshot => ({ launches: [], snoozes: [], automation, adopted: {} })
  const policy = () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autostart: { max: 3, labels: ['approved'] } } } }) as never
  const rowFeed = testRowFeed({ github, threads: () => world.threads, ledger, policy }, () => NOW)
  const launched: Array<{ key: string; op: string }> = []
  const runner = createLaunchRunner({
    sources: {
      github, threads: () => world.threads, ledger, policy, rowFeed,
      automation: () => index,
      startQueue: () => [], autostartRepos: () => null, disabledRepos: () => [], threadLimitPrefs: () => ({}), autostartLaunches: () => [], settle: async () => undefined,
    },
    holds: async () => true,
    launch: async (key, op) => (launched.push({ key, op }), { queued: false }),
    admits: async () => undefined,
    startNow: async () => undefined,
    effects: createEffectClaims({ store: createMemoryStateStore(), holder: 'hub', warn: () => undefined, now: () => NOW }),
    machine: 'beta',
    maxThreads: 500,
    now: () => NOW,
    newId: () => 'id',
  })
  return { world, runner, reads, launched }
}

describe('a launch-rules tick reads only the Fix records its change names (docketship#3053)', () => {
  it('reads no ledger.automation record that a change to one thread does not name for the Fix picks', async () => {
    const r = rig()
    // Seed pass: every story has a running thread, so no PR row is idle and the Fix scan decides none.
    await r.runner.pass()
    // Story 2's thread settles: its PR row reads idle and red, with a spent Fix head.
    const id = threadIdFor(storyKey(2), UUID(2))
    r.world.threads = r.world.threads.map((t) => (t.threadId === id ? { ...t, settledAt: '2026-10-09T11:59:00.000Z', runs: [{ status: 'completed', ordinal: 1, requestedAt: '2026-10-09T11:40:00.000Z', runId: null }] } : t))
    r.reads.clear()
    await r.runner.pass()
    const read = [...r.reads.keys()]
    // The Fix picks ran for story 2's row (its records were read), and read the records of that row only.
    expect(read.some((label) => label.endsWith(':2'))).toBe(true)
    const allowed = new Set(fixRecordsOf(2).map((a) => a.label))
    expect(read.filter((label) => !allowed.has(label))).toEqual([])
    // The Fix on the spent head settled with no push, so the tick relaunches it once (the `fix-relaunch` rule).
    expect(r.launched.filter((l) => l.op === 'fix')).toEqual([{ key: `pr:${REPO}#${prNumberOf(2)}`, op: 'fix' }])
  })
})
