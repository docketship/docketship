// docketship#4856 (reqts/stuck-automation.md): stuck automation is retried or closed by the hub's launch class, and its card waits in `waiting` meanwhile. A cut-off story run is relaunched
// once, a status pending for 24 hours is rerun once, and a red PR with no Fix left closes after 14 quiet days. No test spawns `gh` or reaches T3: the launch verb is recorded and `gh` is a fake.
import { describe, expect, it } from 'vitest'
import { withRowFeed } from '../../helpers/hub-row-feed.js'
import { createLaunchRunner } from '../../../packages/hub/src/automation-launch.ts'
import { stuckWritesWith } from '../../../packages/hub/src/stuck-automation.ts'
import { deriveRows } from '../../../src/core/derive.js'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type EnvSnapshot, type IssueFacts, type LaunchRecord, type PrSnapshot, type RepoPolicy, type Row, type ThreadFacts } from '../../../src/core/model.js'
import { threadIdFor } from '../../../src/launch/ids.js'
import { pickAutostart } from '../../../src/launch/autostart-pick.js'
import { THREAD_LIMITS_KEY } from '../../../src/limits/store.js'
import { createEffectClaims } from '../../../src/state/effect-claims.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { envSnapshot, issueFacts, prSnapshot, threadFacts } from '../../helpers/row-feed.js'

const NOW = new Date('2026-11-29T12:00:00.000Z')
const REPO = 'acme/widgets'
const STORY = `story:${REPO}#1`
const PR = `pr:${REPO}#50`
const UUID = (n: number) => `cccccccc-cccc-4ccc-8ccc-${String(n).padStart(12, '0')}`
const AUTOSTART: Partial<RepoPolicy> = { autostart: { max: 3, labels: ['approved'] } }
const SETTLE = 'Done.\n____________________\nYOU CAN SETTLE THIS ISSUE NOW.\n____________________'
const ago = (hours: number): string => new Date(NOW.getTime() - hours * 3_600_000).toISOString()
const days = (n: number): number => n * 24

const link = { repo: REPO, number: 50, url: `https://github.com/${REPO}/pull/50` }
const openStory = (over: Partial<IssueFacts> = {}): IssueFacts => issueFacts(REPO, 1, { labels: ['approved'], closingPrs: [link], ...over })
const thePr = (over: Partial<PrSnapshot> = {}): PrSnapshot => prSnapshot(REPO, 50, { headRef: 'story/1-widgets', headSha: 'head-a', closes: [STORY], ...over })

const threadOn = (subject: string, n: number, status: 'completed' | 'interrupted' | 'running', text: string, over: Partial<ThreadFacts> = {}): ThreadFacts =>
  threadFacts(threadIdFor(subject as never, UUID(n)), {
    createdAt: ago(30),
    updatedAt: ago(29),
    settledAt: null,
    runs: [{ status, ordinal: 1, requestedAt: ago(30), runId: `run-${n}` }],
    messages: [{ id: `m-${n}`, role: 'assistant', createdAt: ago(29), text, streaming: false, createdBy: null }],
    ...over,
  })

interface World {
  prs: PrSnapshot[]
  issues: IssueFacts[]
  threads?: ThreadFacts[]
  automation?: AutomationRecord[]
  envs?: EnvSnapshot[]
  policy?: Partial<RepoPolicy>
  /** What GitHub answers on the live reads before a close; defaults to the snapshot. */
  live?: { headSha?: string; baseTip?: string; labels?: string[]; state?: string; title?: string; files?: string[]; storyLabels?: string[]; storyBody?: string; storyComments?: string[]; closes?: number[] }
  /** The commit statuses GitHub lists on a head, newest first; by default `ci/external` links to the Actions run that posted it. */
  commitStatuses?: Array<{ context: string; target_url: string | null }>
  /** The status the agent's done-check answers with when it ran nothing (409: no checkout). */
  checkRefuses?: number
  /** The commit statuses done-check's skip read finds on the head. */
  statuses?: string[]
  /** A `gh` call whose argv holds this text fails. */
  ghFails?: string
  launches?: LaunchRecord[]
  /** The owner paused autostart in Settings. */
  paused?: boolean
}

function rig(world: World) {
  const state = { ...world, threads: world.threads ?? [], automation: [...(world.automation ?? [])], envs: world.envs ?? [] }
  const calls = { launch: [] as Array<{ key: string; op: string; text?: string }>, gh: [] as string[][], checks: [] as string[], warnings: [] as string[] }
  const atClose: Array<Array<string | null>> = []
  let ids = 0
  let clock = NOW
  const gh = {
    run: async (args: string[]) => {
      calls.gh.push(args)
      const line = args.join(' ')
      if (world.ghFails !== undefined && line.includes(world.ghFails)) throw new Error('gh refused')
      if (line.includes('/statuses --jq')) return { stdout: (world.commitStatuses ?? [{ context: 'ci/external', target_url: `https://github.com/${REPO}/actions/runs/111` }]).map((status) => JSON.stringify(status)).join('\n'), stderr: '' }
      if (line.startsWith('pr view')) return { stdout: JSON.stringify({ state: world.live?.state ?? 'OPEN', headRefOid: world.live?.headSha ?? state.prs[0]?.headSha, headRefName: 'story/1-widgets', isDraft: false, labels: (world.live?.labels ?? []).map((name) => ({ name })), title: world.live?.title ?? state.prs[0]?.title, body: state.prs[0]?.body ?? '', closingIssuesReferences: (world.live?.closes ?? [1]).map((number) => ({ number, repository: { name: 'widgets', owner: { login: 'acme' } } })) }), stderr: '' }
      if (line.includes('/pulls/50/files')) return { stdout: `${(world.live?.files ?? state.prs[0]?.files ?? []).join('\n')}\n`, stderr: '' }
      if (line.includes(`repos/${REPO}/issues/1 --jq {`)) return { stdout: JSON.stringify({ title: 'Story 1', labels: world.live?.storyLabels ?? state.issues[0]?.labels ?? [], body: world.live?.storyBody ?? 'body' }), stderr: '' }
      if (line.includes(`repos/${REPO}/issues/1/comments --jq`)) return { stdout: (world.live?.storyComments ?? []).map((body, i) => JSON.stringify({ id: i + 1, body })).join('\n'), stderr: '' }
      if (args[0] === 'pr' && args[1] === 'close') atClose.push(state.automation.filter((a) => a.rule === 'fix-closed').map((a) => a.value))
      if (line.includes('/git/ref/heads/')) return { stdout: `${world.live?.baseTip ?? state.envs[0]?.sha}\n`, stderr: '' }
      if (line.includes(`repos/${REPO}/issues/1 --jq .body`)) return { stdout: 'body\n', stderr: '' }
      return { stdout: '', stderr: '' }
    },
  }
  const policy = () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, ...AUTOSTART, ...(world.policy ?? {}) } } }) as never
  const ledger = () => ({ launches: [...(world.launches ?? [])], snoozes: [], automation: [...state.automation], adopted: {} })
  const limitPrefs: Record<string, string> = world.paused === true ? { [THREAD_LIMITS_KEY]: JSON.stringify({ total: { autostartPausedAt: ago(1) } }) } : {}
  const github = () => ({ issues: state.issues, prs: state.prs, envs: state.envs, problem: null })
  const runner = createLaunchRunner({
    sources: withRowFeed({
      github, threads: () => state.threads, ledger, policy,
      startQueue: () => [], autostartRepos: () => null, disabledRepos: () => [], threadLimitPrefs: () => limitPrefs, autostartLaunches: () => [], settle: async () => undefined,
    }, () => clock),
    holds: async () => true,
    launch: async (key, op, flags) => {
      calls.launch.push({ key, op, ...(flags?.text === undefined ? {} : { text: flags.text }) })
      return { queued: false }
    },
    admits: async () => undefined,
    startNow: async () => undefined,
    effects: createEffectClaims({ store: createMemoryStateStore(), holder: 'hub', warn: () => undefined, now: () => clock }),
    machine: 'beta',
    maxThreads: 4,
    now: () => clock,
    automation: { record: async (_id, record) => void state.automation.push(record), mark: async () => undefined },
    newId: () => `id-${(ids += 1)}`,
    stuckWrites: stuckWritesWith(gh as never),
    checks: {
      run: (async (run: { check: string; sha: string }) => {
        if (world.checkRefuses !== undefined) throw Object.assign(new Error('no checkout'), { code: world.checkRefuses })
        calls.checks.push(`${run.check} ${run.sha}`)
      }) as never,
      machineOf: () => 'beta',
      statuses: async () => world.statuses ?? ['docketship/done-when'],
    },
    warn: (line) => void calls.warnings.push(line),
  })
  const rows = (): Map<string, Row> => new Map(deriveRows({ github: github(), t3: { threads: state.threads, problem: null }, ledger: ledger(), policy: policy() }, clock).rows.map((r) => [r.key, r]))
  const row = (key: string): Row => {
    const found = rows().get(key)
    if (found === undefined) throw new Error(`no row ${key}`)
    return found
  }
  return {
    runner, calls, state, row, atClose,
    advance: (hours: number) => void (clock = new Date(clock.getTime() + hours * 3_600_000)),
    records: (rule: string) => state.automation.filter((a) => a.rule === rule).map((a) => [a.threadId, a.key, a.value]),
    ghLines: () => calls.gh.map((args) => args.join(' ')),
    clock: () => clock,
  }
}

const storyStarts = (r: ReturnType<typeof rig>) => r.calls.launch.filter((l) => l.key === STORY)

describe('docketship#4856: a cut-off story run is relaunched once', () => {
  const cut = (n: number, how: 'interrupted' | 'missing'): ThreadFacts =>
    how === 'interrupted'
      ? threadOn(STORY, n, 'interrupted', 'Working on it.', { branch: 'story/1-widgets' })
      : threadOn(STORY, n, 'completed', 'I stopped here.', { branch: 'story/1-widgets' })
  const nudged = (thread: ThreadFacts): AutomationRecord[] => [1, 2, 3].map((count) => ({ threadId: thread.threadId, rule: 'nudge', key: `old-${count}`, value: null, at: ago(29.5), status: 'sent' }) as AutomationRecord)

  for (const how of ['interrupted', 'missing'] as const) {
    it(`relaunches a story whose run ended ${how} on an open PR, with no needs-you card, then parks a second one`, async () => {
      const first = cut(1, how)
      // No `approved` label: a thread someone already started is relaunched whatever the autostart labels say.
      const r = rig({ prs: [thePr()], issues: [openStory({ labels: [] })], threads: [first], automation: how === 'missing' ? nudged(first) : [] })
      const before = r.row(STORY)
      // The story's PR row takes on its cut-off thread, so its card leaves needs-you too.
      expect(r.row(PR).presentation).toMatchObject({ section: 'waiting', label: expect.stringContaining('Relaunching once') })
      expect(before.presentation.section).toBe('waiting')
      expect(before.presentation.label).toContain('Relaunching once:')
      expect(before.presentation.actions.map((a) => a.op)).toContain('start-new')
      expect(before.presentation.decision).toBeUndefined()

      await r.runner.pass()
      expect(storyStarts(r)).toEqual([{ key: STORY, op: 'start-new', text: expect.stringContaining(`PR #50`) }])
      expect(r.records('retry')).toEqual([[first.threadId, STORY, null]])
      // Sent, and the new thread is not listed yet: neither card asks the owner.
      expect([r.row(STORY).presentation.section, r.row(PR).presentation.section]).toEqual(['running', 'waiting'])

      // The relaunched thread is cut off too: the story waits for the owner, as before.
      const second = cut(2, how)
      r.state.threads = [{ ...second, createdAt: ago(1), updatedAt: ago(1) }, { ...first, settledAt: ago(2) }]
      if (how === 'missing') r.state.automation.push(...nudged(second))
      await r.runner.pass()
      await r.runner.pass()
      expect(storyStarts(r)).toHaveLength(1)
      const after = r.row(STORY)
      expect(r.row(PR).presentation.label).not.toContain('Relaunching once')
      expect(after.presentation.section).toBe('needs-you')
      expect(after.presentation.label).toContain('Retried once, stuck again')
    })
  }

  it('waits, and spends nothing, while a thread is live on the story PR', async () => {
    const fix = threadOn(PR, 7, 'running', 'Fixing.')
    const r = rig({ prs: [thePr({ checks: 'failure' })], issues: [openStory()], threads: [cut(1, 'interrupted'), fix] })
    await r.runner.pass()
    expect(storyStarts(r)).toEqual([])
    expect(r.records('retry')).toEqual([])
    expect(r.row(STORY).presentation.section).not.toBe('needs-you')
  })

  it('relaunches nothing after a Stop request, and the card stays with the owner', async () => {
    const thread = cut(1, 'interrupted')
    const r = rig({ prs: [thePr()], issues: [openStory()], threads: [thread], automation: [{ threadId: thread.threadId, rule: 'stop-request', key: 'run-1', value: null, at: ago(29) }] })
    expect(r.row(STORY).presentation.section).toBe('needs-you')
    await r.runner.pass()
    expect(storyStarts(r)).toEqual([])
  })

  it('starts no build for a cut-off thread that was not building the story, such as a discussion', async () => {
    const talk = cut(1, 'interrupted')
    const record: LaunchRecord = { threadId: talk.threadId, subjectKey: STORY, kind: 'discuss', commandId: null, createdAt: ago(30), attempts: 1, attemptedAt: ago(30), errorCode: null, errorText: null, dismissedAt: null, branch: 'story/1-widgets', sentAt: ago(30), step: 'thread' }
    const r = rig({ prs: [thePr()], issues: [openStory()], threads: [talk], launches: [record] })
    expect(r.row(STORY).presentation.label).not.toContain('Relaunching once')
    await r.runner.pass()
    expect(storyStarts(r)).toEqual([])
  })

  it('relaunches no story that waits on a parked question', async () => {
    const r = rig({ prs: [thePr()], issues: [openStory({ labels: ['needs-decision'], parked: ['Which schema?'] })], threads: [cut(1, 'interrupted')] })
    await r.runner.pass()
    expect(storyStarts(r)).toEqual([])
    expect(r.row(STORY).presentation.label).not.toContain('Relaunching once')
  })
})

describe('docketship#4856: a status pending for 24 hours is rerun once', () => {
  const pending = (name: string, hours: number, over: Partial<PrSnapshot> = {}): PrSnapshot => thePr({ checks: 'pending', pendingStatus: { name, since: ago(hours) }, ...over })
  // The history of a stuck PR seen live: the Fix, its relaunch and the escalated Fix all settled with no push, so no Fix is left to run on the head.
  const fixed = (): Pick<World, 'threads' | 'automation'> => ({
    threads: [threadOn(PR, 3, 'completed', SETTLE, { createdAt: ago(20), updatedAt: ago(20), settledAt: ago(20) })],
    automation: (['fix', 'fix-relaunch', 'fix-escalated'] as const).map((rule, i) => ({ threadId: PR, rule, key: 'head-a', value: null, at: ago(23 - i) })),
  })

  it('runs done-check again at the same head for a pending docketship/done-when, past the statuses skip, and shows the rerun', async () => {
    const r = rig({ prs: [pending('docketship/done-when', 25)], issues: [openStory()], ...fixed() })
    expect(r.row(PR).presentation).toMatchObject({ section: 'waiting', label: expect.stringContaining('the hub is rerunning it') })
    await r.runner.pass()
    expect(r.calls.checks).toEqual(['done-check head-a'])
    expect(r.records('status-rerun')).toEqual([[PR, 'docketship/done-when', 'head-a']])
    const sent = r.row(PR).presentation
    expect(sent.section).toBe('waiting')
    expect(sent.label).toContain('rerun sent 2026-11-29 12:00Z')
    expect(r.ghLines().some((line) => line.includes('run rerun') || line.includes('/git/'))).toBe(false)
    await r.runner.pass()
    expect(r.calls.checks).toHaveLength(1)
    // Still pending a day after the one rerun: the owner is next.
    r.advance(24.1)
    expect(r.row(PR).presentation.section).toBe('needs-you')
    await r.runner.pass()
    expect(r.calls.checks).toHaveLength(1)
  })

  it('still reruns a status that was already pending for days when the hub first looks', async () => {
    const r = rig({ prs: [pending('docketship/done-when', 75)], issues: [openStory()], ...fixed() })
    await r.runner.pass()
    expect(r.calls.checks).toEqual(['done-check head-a'])
    expect(r.row(PR).presentation).toMatchObject({ section: 'waiting', label: expect.stringContaining('rerun sent') })
  })

  const reruns = (r: ReturnType<typeof rig>) => r.ghLines().filter((line) => line.startsWith('run rerun'))
  const movesHead = (r: ReturnType<typeof rig>) => r.ghLines().some((line) => line.includes('/git/'))

  it('reruns the Actions run that posted any other pending status, at the same head, once per status name', async () => {
    const r = rig({ prs: [pending('ci/external', 25)], issues: [openStory()], ...fixed() })
    await r.runner.pass()
    expect(reruns(r)).toEqual([`run rerun 111 --repo ${REPO}`])
    expect(r.ghLines()).toContain(`api --paginate repos/${REPO}/commits/head-a/statuses --jq .[] | {context, target_url}`)
    // A new head would give the PR a fresh set of Fix runs and restart its 14-day close.
    expect(movesHead(r)).toBe(false)
    expect(r.calls.launch.filter((l) => l.key === PR)).toEqual([])
    expect(r.records('status-rerun')).toEqual([[PR, 'ci/external', 'head-a']])
    await r.runner.pass()
    expect(reruns(r)).toHaveLength(1)
  })

  it('reruns only the run each pending status links to, reading the newest status of each name', async () => {
    const run = (id: number) => `https://github.com/${REPO}/actions/runs/${id}/job/9`
    const r = rig({ prs: [pending('ci/a, ci/b', 25)], issues: [openStory()], ...fixed(), commitStatuses: [{ context: 'ci/a', target_url: run(2) }, { context: 'ci/a', target_url: run(1) }, { context: 'ci/b', target_url: run(2) }, { context: 'ci/green', target_url: run(3) }] })
    await r.runner.pass()
    expect(reruns(r)).toEqual([`run rerun 2 --repo ${REPO}`])
  })

  for (const [why, commitStatuses] of [['an outside app posted', [{ context: 'ci/external', target_url: 'https://vercel.com/acme/deploy/9' }]], ['has no link', [{ context: 'ci/external', target_url: null }]], ['links to another repo', [{ context: 'ci/external', target_url: 'https://github.com/acme/other/actions/runs/7' }]]] as const) {
    it(`reruns nothing for a status that ${why}, counts the rerun as failed, and asks the owner`, async () => {
      const r = rig({ prs: [pending('ci/external', 25)], issues: [openStory()], ...fixed(), commitStatuses: [...commitStatuses] })
      await r.runner.pass()
      expect(reruns(r)).toEqual([])
      expect(r.records('status-rerun')).toEqual([[PR, 'ci/external', 'head-a'], [PR, 'ci/external', 'failed']])
      expect(r.row(PR).presentation.section).toBe('needs-you')
    })
  }

  it('sends at most 5 status reruns in an hour', async () => {
    const earlier = Array.from({ length: 5 }, (_, i): AutomationRecord => ({ threadId: `pr:${REPO}#${90 + i}`, rule: 'status-rerun', key: 'ci/external', value: 'old', at: ago(0.5) }))
    const history = fixed()
    const r = rig({ prs: [pending('ci/external', 25)], issues: [openStory()], threads: history.threads, automation: [...(history.automation ?? []), ...earlier] })
    await r.runner.pass()
    expect(reruns(r)).toEqual([])
    r.advance(1)
    await r.runner.pass()
    expect(reruns(r)).toHaveLength(1)
  })

  it('holds the card in waiting before the 24 hours are up, and sends nothing', async () => {
    const r = rig({ prs: [pending('ci/external', 2)], issues: [openStory()] })
    expect(r.row(PR).presentation).toMatchObject({ section: 'waiting', label: expect.stringContaining('the hub reruns it after 2026-11-30 10:00Z') })
    await r.runner.pass()
    expect(r.records('status-rerun')).toEqual([])
    expect(r.ghLines().some((line) => line.includes('run rerun') || line.includes('/git/'))).toBe(false)
  })

  it('reruns nothing for a PR with a pending question, and leaves its card in needs-you', async () => {
    const r = rig({ prs: [pending('ci/external', 25, { labels: ['needs-decision'] })], issues: [openStory()] })
    expect(r.row(PR).presentation.section).toBe('needs-you')
    await r.runner.pass()
    expect(r.records('status-rerun')).toEqual([])
  })

  it('counts a done-check that ran nothing as the failed rerun, and returns the card to needs-you', async () => {
    const r = rig({ prs: [pending('docketship/done-when', 25)], issues: [openStory()], checkRefuses: 409, ...fixed() })
    await r.runner.pass()
    await new Promise((resolve) => setImmediate(resolve))
    expect(r.records('status-rerun')).toEqual([[PR, 'docketship/done-when', 'head-a'], [PR, 'docketship/done-when', 'failed']])
    expect(r.row(PR).presentation.section).toBe('needs-you')
  })

  it('reruns no done-check that refused an untrusted body, which only a trusted edit clears', async () => {
    const world = fixed()
    const r = rig({ prs: [pending('docketship/done-when', 25)], issues: [openStory()], threads: world.threads, automation: [...(world.automation ?? []), { threadId: PR, rule: 'done-check', key: 'head-a', value: 'untrusted body', at: ago(25) }] })
    expect(r.row(PR).presentation.section).toBe('needs-you')
    await r.runner.pass()
    expect(r.calls.checks).toEqual([])
    expect(r.records('status-rerun')).toEqual([])
  })

  it('keeps the card with the owner while T3 cannot be read, since the hub cannot act then', () => {
    const rows = deriveRows({
      github: { issues: [openStory()], prs: [pending('ci/external', 25)], envs: [], problem: null },
      t3: { threads: [], problem: { kind: 'unreachable', message: 'T3 did not answer' } as never },
      ledger: { launches: [], snoozes: [], automation: [], adopted: {} },
      policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, ...AUTOSTART } } } as never,
    }, NOW).rows
    expect(rows.find((row) => row.key === PR)?.presentation.label).not.toContain('the hub')
  })

  it('records a refused rerun as spent and returns the card to needs-you', async () => {
    const r = rig({ prs: [pending('ci/external', 25)], issues: [openStory()], ghFails: 'run rerun', ...fixed() })
    await r.runner.pass()
    expect(r.records('status-rerun')).toEqual([[PR, 'ci/external', 'head-a'], [PR, 'ci/external', 'failed']])
    expect(r.row(PR).presentation.section).toBe('needs-you')
    await r.runner.pass()
    expect(r.ghLines().filter((line) => line.startsWith('run rerun'))).toHaveLength(1)
  })
})

describe('docketship#4856: a red PR with no Fix left closes after 14 quiet days', () => {
  const DEV = envSnapshot(REPO, 'develop', { sha: 'tip-1111111', checks: 'success' })
  const red = (over: Partial<PrSnapshot> = {}): PrSnapshot => thePr({ checks: 'failure', failingChecks: [{ name: 'unit', signature: 'FAILURE' }], ...over })
  const LAST_FIX = (hours: number): ThreadFacts => threadOn(PR, 3, 'completed', `Nothing to push.\n${SETTLE}`, { createdAt: ago(hours), updatedAt: ago(hours), settledAt: ago(hours) })
  const spent = (hours: number, tip = DEV.sha): AutomationRecord[] => [
    { threadId: PR, rule: 'fix', key: 'head-0', value: null, at: ago(hours + 3) },
    { threadId: PR, rule: 'fix', key: 'head-1', value: null, at: ago(hours + 2) },
    { threadId: PR, rule: 'fix', key: 'head-a', value: null, at: ago(hours + 1) },
    { threadId: PR, rule: 'fix-noop-base', key: 'head-a', value: tip, at: ago(hours + 1) },
    { threadId: PR, rule: 'fix-exhausted', key: 'head-a', value: tip, at: ago(hours) },
  ]
  const exhausted = (age: number, over: Partial<World> = {}): World => ({ prs: [red()], issues: [openStory()], envs: [DEV], threads: [LAST_FIX(age + 1)], automation: spent(age), ...over })
  const closes = (r: ReturnType<typeof rig>) => r.calls.gh.filter((args) => args[0] === 'pr' && args[1] === 'close')

  it('sends no rerun and closes nothing while autostart is paused', async () => {
    const r = rig(exhausted(days(15), { paused: true }))
    await r.runner.pass()
    expect(closes(r)).toEqual([])
    expect(r.records('story-reopened')).toEqual([])
  })

  it('closes the PR, comments the failing check, the last Fix run and the reopened story, and writes the story ready', async () => {
    const r = rig(exhausted(days(14) + 1))
    await r.runner.pass()
    expect(closes(r)).toHaveLength(1)
    const [, , number, , repo, flag, comment] = closes(r)[0] ?? []
    expect([number, repo, flag]).toEqual(['50', REPO, '--comment'])
    expect(comment).toContain('Closed as not planned')
    expect(comment).toContain('`unit`')
    expect(comment).toContain(`Last Fix run: ${ago(days(14) + 2).slice(0, 10)}`)
    expect(comment).toContain('head-a')
    expect(comment).toContain(LAST_FIX(0).threadId)
    expect(comment).toContain(`Reopened for the next build: ${REPO}#1`)
    // The story reads ready before the PR closes.
    const lines = r.ghLines()
    const readied = lines.findIndex((line) => line.startsWith(`api repos/${REPO}/issues/1/comments -f body=`) && line.includes('"status":"ready"'))
    expect(readied).toBeGreaterThanOrEqual(0)
    expect(readied).toBeLessThan(lines.findIndex((line) => line.startsWith('pr close')))
    expect(r.records('fix-closed')).toEqual([[PR, 'head-a', DEV.sha]])
    expect(r.records('story-reopened')).toEqual([[STORY, PR, 'head-a']])
    expect(r.calls.launch.filter((l) => l.key === PR)).toEqual([])
    // The owner reopens the PR and pushes; the new head uses up its Fixes too. The PR is the owner's now: the hub never closes it again.
    r.state.prs = [red({ headSha: 'head-b' })]
    r.state.automation.push({ threadId: PR, rule: 'fix', key: 'head-b', value: null, at: NOW.toISOString() }, { threadId: PR, rule: 'fix-exhausted', key: 'head-b', value: DEV.sha, at: NOW.toISOString() })
    r.advance(days(20))
    await r.runner.pass()
    expect(closes(r)).toHaveLength(1)
  })

  it('shows the card in waiting with the close date until then, and closes nothing', async () => {
    const r = rig(exhausted(days(13)))
    expect(r.row(PR).presentation).toMatchObject({ section: 'waiting', label: expect.stringContaining('one more Fix once develop moves past tip-111; else the hub closes this PR after 2026-11-30') })
    expect(r.row(PR).presentation.decision).toBeUndefined()
    await r.runner.pass()
    expect(closes(r)).toEqual([])
  })

  it('launches the one more Fix instead of closing once the base has moved, and promises no step of its own for it', async () => {
    const r = rig(exhausted(days(15), { envs: [{ ...DEV, sha: 'tip-2222222' }], automation: spent(days(15)) }))
    // The Fix pick has holds of its own, so its note words the card; the derive promises nothing it cannot know.
    expect(r.row(PR).presentation.label).not.toContain('moved')
    await r.runner.pass()
    expect(closes(r)).toEqual([])
    expect(r.calls.launch.filter((l) => l.key === PR).map((l) => l.op)).toEqual(['fix'])
    r.state.threads.push(threadOn(PR, 9, 'running', 'Rebasing.', { createdAt: ago(0), updatedAt: ago(0), messages: [{ id: 'm-9', role: 'assistant', createdAt: ago(0), text: 'Rebasing.', streaming: false, createdBy: null }] }))
    expect(r.row(PR).presentation.section).toBe('running')
  })

  it('writes fix-closed before the close, marks a refused close failed, and closes on a later pass', async () => {
    const world = exhausted(days(15), { ghFails: 'pr close' })
    const r = rig(world)
    await r.runner.pass()
    expect(r.records('fix-closed')).toEqual([[PR, 'head-a', DEV.sha], [PR, 'head-a', 'failed']])
    delete world.ghFails
    r.advance(2)
    await r.runner.pass()
    expect(r.atClose).toEqual([[DEV.sha, 'failed', DEV.sha]])
    await r.runner.pass()
    expect(closes(r)).toHaveLength(2)
  })

  for (const [why, live] of [['a title that matches a hold word', { title: 'feat: rotate the prod secret' }], ['a held path', { files: ['infra/db.tf'] }], ['a story that gained needs-decision', { storyLabels: ['approved', 'needs-decision'] }], ['a story that gained a parked question', { storyBody: '## Parked\n- Which schema should it use?' }], ['a story marked needs-input', { storyComments: ['<!-- docketship:status {"status":"needs-input","reason":"a question"} -->'] }], ['a PR that now closes another issue', { closes: [1, 2] }]] as const) {
    it(`closes nothing when GitHub shows ${why} the mirror has not read yet`, async () => {
      const r = rig(exhausted(days(15), { live: live as World['live'], policy: { mergeHold: { hold: ['prod secret'], holdPaths: ['infra/**'], labels: [] } } }))
      await r.runner.pass()
      expect(r.ghLines().some((line) => line.includes('--jq {') || line.startsWith('pr view'))).toBe(true)
      expect(closes(r)).toEqual([])
      expect(r.records('fix-closed')).toEqual([])
    })
  }

  it('closes at most 3 PRs in an hour', async () => {
    const earlier = Array.from({ length: 3 }, (_, i): AutomationRecord => ({ threadId: `pr:${REPO}#${90 + i}`, rule: 'fix-closed', key: 'x', value: 'tip', at: ago(0.5) }))
    const r = rig(exhausted(days(15), { automation: [...spent(days(15)), ...earlier] }))
    await r.runner.pass()
    expect(closes(r)).toEqual([])
    r.advance(1)
    await r.runner.pass()
    expect(closes(r)).toHaveLength(1)
  })

  it('closes nothing while the relaunch of a cut-off run on its story is under way', async () => {
    const cutRun = threadOn(STORY, 1, 'interrupted', 'Working.', { branch: 'story/1-widgets', createdAt: ago(days(20)), updatedAt: ago(days(20)) })
    const r = rig(exhausted(days(15), { threads: [LAST_FIX(days(15) + 1), cutRun] }))
    await r.runner.pass()
    expect(storyStarts(r)).toHaveLength(1)
    expect(closes(r)).toEqual([])
  })

  it('never closes a PR a merge hold covers: its card waits 14 days, then returns to needs-you', async () => {
    const hold = { mergeHold: { hold: [], holdPaths: ['infra/**'], labels: [] } }
    const young = rig(exhausted(days(3), { prs: [red({ files: ['infra/db.tf'] })], policy: hold }))
    expect(young.row(PR).presentation.section).toBe('waiting')
    expect(young.row(PR).presentation.label).not.toContain('closes this PR')
    const old = rig(exhausted(days(15), { prs: [red({ files: ['infra/db.tf'] })], policy: hold }))
    expect(old.row(PR).presentation.section).toBe('needs-you')
    await old.runner.pass()
    expect(closes(old)).toEqual([])
  })

  const asks: Array<[string, Partial<World>]> = [
    ['the PR carries needs-decision', { prs: [red({ labels: ['needs-decision'] })] }],
    ['the story has a parked question', { issues: [openStory({ labels: ['approved', 'needs-decision'], parked: ['Which schema?'] })] }],
    ['the last Fix ended waiting on the owner', { threads: [threadOn(PR, 3, 'completed', 'WAITING ON OWNER: Should this drop the old table?', { createdAt: ago(days(16)), updatedAt: ago(days(16)), settledAt: ago(days(16)) })] }],
    ['the PR closes no open story', { prs: [red({ closes: [] })], issues: [] }],
  ]
  for (const [why, over] of asks) {
    it(`closes nothing while ${why}`, async () => {
      const r = rig(exhausted(days(15), over))
      await r.runner.pass()
      expect(closes(r)).toEqual([])
      expect(r.records('fix-closed')).toEqual([])
    })
  }

  for (const [why, live] of [['its head moved', { headSha: 'head-b' }], ['the base moved', { baseTip: 'tip-9999999' }], ['it gained a blocking label', { labels: ['ready-for-human'] }], ['it is already closed', { state: 'CLOSED' }]] as const) {
    it(`reads the PR and base again before the close, and stops when ${why}`, async () => {
      const r = rig(exhausted(days(15), { live: live as World['live'] }))
      await r.runner.pass()
      expect(closes(r)).toEqual([])
      expect(r.records('fix-closed')).toEqual([])
    })
  }

  it('does not let the old build thread close the reopened story as done, and autostart builds it again', async () => {
    const built = threadOn(STORY, 1, 'completed', SETTLE, { branch: 'story/1-widgets', createdAt: ago(days(30)), updatedAt: ago(days(30)), settledAt: ago(days(30)) })
    const ready: IssueFacts = openStory({ closingPrs: [], marker: { status: 'ready', rawStatus: 'ready', reason: 'its PR closed', until: null, confirmedAt: null } as IssueFacts['marker'] })
    const unclaimed = rig({ prs: [], issues: [ready], threads: [built] })
    expect(unclaimed.row(STORY).state.facts).toMatchObject({ kind: 'needs-owner', need: 'done-claimed' })
    const reopened = rig({ prs: [], issues: [ready], threads: [built], automation: [{ threadId: STORY, rule: 'story-reopened', key: PR, value: 'head-a', at: ago(1) }] })
    const row = reopened.row(STORY)
    expect(row.state.facts).toMatchObject({ kind: 'ready' })
    expect(pickAutostart({
      rows: [row], issues: [ready], policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, ...AUTOSTART } } } as never, list: null, limits: { machineMaxThreads: 4, totalMaxThreads: null, machineAutostartsPerHour: null, totalAutostartsPerHour: null, autostartPausedAt: null, reserveSlots: 0 },
      ownLastHour: 0, peerLastHour: 0, peerRunning: 0, queued: () => false, automation: [], launches: [], now: reopened.clock(),
    }).map((p) => p.key)).toEqual([STORY])
  })
})

// docketship#4869: a head whose Fix, retry and escalated Fix all ended with no push can sit below both launch limits (one head sha, three attempts). It has no `fix-exhausted` record until the hub writes one,
// and the extra Fix, the waiting card and the 14-day close all read that record.
describe('docketship#4869: a red PR whose Fix attempts ended below a launch limit gets the same next step as a used-up one', () => {
  const DEV = envSnapshot(REPO, 'develop', { sha: 'tip-1111111', checks: 'success' })
  const red = thePr({ checks: 'failure', failingChecks: [{ name: 'unit', signature: 'FAILURE' }] })
  const record = (rule: AutomationRecord['rule'], hours: number, value: string | null = null): AutomationRecord => ({ threadId: PR, rule, key: 'head-a', value, at: ago(hours) })
  const settledFix = (n: number, hours: number): ThreadFacts => threadOn(PR, n, 'completed', `Nothing to push.\n${SETTLE}`, { createdAt: ago(hours), updatedAt: ago(hours), settledAt: ago(hours) })
  // The first Fix, the hub's CI rerun, the relaunch of the settled Fix and the escalated Fix, each ended with no push, `age` hours ago for the last.
  const attempts = (age: number): Pick<World, 'threads' | 'automation'> => ({
    threads: [settledFix(1, age + 6), settledFix(2, age + 4), settledFix(3, age + 2)],
    automation: [record('fix', age + 6.1), record('fix-noop-base', age + 6.1, DEV.sha), record('fix-rerun', age + 5), record('fix-relaunch', age + 4.1), record('fix-escalated', age + 2.1)],
  })
  const world = (over: Partial<World> = {}): World => ({ prs: [red], issues: [openStory()], envs: [DEV], ...attempts(1), ...over })
  const closes = (r: ReturnType<typeof rig>) => r.calls.gh.filter((args) => args[0] === 'pr' && args[1] === 'close')
  const fixes = (r: ReturnType<typeof rig>) => r.calls.launch.filter((l) => l.key === PR).map((l) => l.op)

  it('reads needs-you with no step until the hub writes fix-exhausted, then waits with the same close date as a used-up head', async () => {
    const r = rig(world())
    expect(r.row(PR).presentation.section).toBe('needs-you')
    await r.runner.pass()
    expect(r.records('fix-exhausted')).toEqual([[PR, 'head-a', DEV.sha]])
    expect(fixes(r)).toEqual([])
    expect(r.row(PR).presentation).toMatchObject({ section: 'waiting', label: expect.stringContaining('one more Fix once develop moves past tip-111; else the hub closes this PR after 2026-12-13') })
    await r.runner.pass()
    expect(r.records('fix-exhausted')).toHaveLength(1)
  })

  it('launches the one extra Fix once the base has moved', async () => {
    const r = rig(world({ envs: [{ ...DEV, sha: 'tip-2222222' }], automation: [...(attempts(1).automation ?? []), record('fix-exhausted', 0.5, DEV.sha)] }))
    await r.runner.pass()
    expect(fixes(r)).toEqual(['fix'])
    expect(closes(r)).toEqual([])
  })

  it('closes the PR after 14 quiet days on the same base tip, as it closes a fix-exhausted head', async () => {
    const r = rig(world())
    await r.runner.pass()
    r.advance(days(14) + 1)
    await r.runner.pass()
    expect(closes(r)).toHaveLength(1)
    expect(r.records('fix-closed')).toEqual([[PR, 'head-a', DEV.sha]])
    expect(fixes(r)).toEqual([])
  })

  it('writes no fix-exhausted while the escalated Fix is still running', async () => {
    const running = threadOn(PR, 3, 'running', 'Working.', { createdAt: ago(3), updatedAt: ago(3) })
    const r = rig(world({ threads: [settledFix(1, 7), settledFix(2, 5), running] }))
    await r.runner.pass()
    expect(r.records('fix-exhausted')).toEqual([])
  })

  it('writes no fix-exhausted for a head the escalated Fix has not run on yet', async () => {
    const r = rig(world({ threads: attempts(1).threads?.slice(0, 2), automation: attempts(1).automation?.filter((a) => a.rule !== 'fix-escalated') }))
    await r.runner.pass()
    expect(r.records('fix-exhausted')).toEqual([])
  })

  it('never closes it while a merge hold covers it: its card waits 14 days, then returns to needs-you', async () => {
    const held = world({ prs: [{ ...red, files: ['infra/db.tf'] }], policy: { mergeHold: { hold: [], holdPaths: ['infra/**'], labels: [] } } })
    const r = rig(held)
    await r.runner.pass()
    expect(r.row(PR).presentation.section).toBe('waiting')
    r.advance(days(15))
    await r.runner.pass()
    expect(r.row(PR).presentation.section).toBe('needs-you')
    expect(closes(r)).toEqual([])
  })

  it('never closes it while its story has a parked question', async () => {
    const r = rig(world({ issues: [openStory({ labels: ['approved', 'needs-decision'], parked: ['Which schema?'] })] }))
    await r.runner.pass()
    r.advance(days(15))
    await r.runner.pass()
    expect(r.row(PR).presentation.section).toBe('needs-you')
    expect(closes(r)).toEqual([])
  })
})
