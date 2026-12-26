// docketship#2259 (reqts/hub-automation.md, story 7): the launch class on the hub, at the agent-link boundary.
// A real hub over a memory store, with fake agents that are raw WebSocket clients: each records every command the hub sends and answers as an agent does.
// The runner's pass is called directly (`hub.launchRunner.pass()`), and the timer is parked, so a test controls when the hub looks. No test starts T3, `gh` or a bridge.
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { HubStore } from '../../../src/ports/hub-store.ts'
import { createHubLedgerStore } from '../../../packages/hub/src/hub-ledger-store.ts'
import { createHubMirrorStore } from '../../../packages/hub/src/hub-mirror-store.ts'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import type { ThreadSchema } from '@docketship/contracts'
import type { z } from 'zod'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import { createAutomationWriter } from '../../../packages/hub/src/index.ts'
import type { TokenBroker } from '../../../src/github-app/token-broker.js'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.js'
import { announceLedgerChange, dismissSharedLaunch } from '../../../src/launch/shared-ledger.js'
import { START_QUEUE_SET, announceQueueChange, putQueuedPress, queueKeysOf } from '../../../src/launch/shared-start-queue.js'
import type { AutomationClass } from '../../../packages/core/src/automation-owner.js'
import { createHubOwnerLeases, REGISTERED_RUNNERS } from '../../../packages/core/src/automation-owner.js'
import type { MirrorIssue, MirrorMeta } from '../../../src/github-mirror/types.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import type { StateStore } from '../../../src/state/state-store.js'

const TOKEN = 'test-token'
const REPO = 'acme/app'
const NOW = '2026-11-06T12:00:00.000Z'
const iso = (text: string): string => new Date(text).toISOString()
const b64 = (text: string): string => Buffer.from(text).toString('base64url')
const keyOf = (story: number): string => `story:${REPO}#${story}`

const issue = (number: number): MirrorIssue => ({
  number, title: `Story ${number}`, state: 'open', stateReason: null, body: `## Done when\n- [ ] it works (${number})\n\n## Won't\n- Anything else.\n\n## Related\n- #2: both assume the hub is up. agrees\n`, url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: '2026-11-04T08:00:00Z', createdAt: `2026-11-01T08:0${number % 10}:00Z`, labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }], comments: [],
  parent: { number: 1, state: 'open', labels: ['epic'] },
})
const META: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: null }

type AgentThread = z.infer<typeof ThreadSchema>
const SONNET = { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5', options: [{ id: 'effort', value: 'high' }] }
const threadOf = (story: number, projectId: string): AgentThread => ({
  threadId: `dk.${b64(keyOf(story))}.0001`, title: `Work story ${story}`, projectId,
  createdAt: iso('2026-11-06T11:58:00Z'), updatedAt: iso('2026-11-06T11:59:30Z'), settledAt: null, archivedAt: null, deletedAt: null,
  branch: `story/${story}-x`, worktreePath: `/tmp/wt-${story}`, parentThreadId: null,
  runs: [{ status: 'running', ordinal: 1, requestedAt: iso('2026-11-06T11:58:30Z'), runId: `run-${story}` }],
  messages: [
    { id: 'm2', role: 'assistant', createdAt: iso('2026-11-06T11:59:00Z'), text: 'GOAL: build it', streaming: false, createdBy: null },
    { id: 'm1', role: 'user', createdAt: iso('2026-11-06T11:58:10Z'), text: `Work story ${story}`, streaming: false, createdBy: null },
  ],
  openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null,
})

const hubs: RunningHub[] = []
const sockets: WebSocket[] = []
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate()
  for (const hub of hubs.splice(0)) await hub.stop()
})

interface Sent { kind: string; requestId?: string; threadId?: string; brief?: string; launch?: { subjectKey: string; kind: string }; worktree?: { branch?: string } }
interface Machine { launches: Sent[]; onLaunch: (fn: () => void) => void; send: (message: Record<string, unknown>) => void; /** The error code the agent answers the next launch with, as one that failed. */ failNext: (code: string, text: string) => void }

/** With `onCheck`, the agent's hello says it serves `check`, and it answers each one with the report `onCheck` returns. */
async function connect(hub: RunningHub, id: string, environmentId: string, threads: AgentThread[], onCheck?: (message: Record<string, unknown>) => Record<string, unknown>): Promise<Machine> {
  const socket = new WebSocket(`${hub.url.replace('http', 'ws')}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  sockets.push(socket)
  await new Promise((resolve) => socket.once('open', resolve))
  let failing: { code: string; text: string } | null = null
  const machine: Machine = { launches: [], onLaunch: () => undefined, send: (message) => socket.send(JSON.stringify({ v: 1, ...message })), failNext: (code, text) => void (failing = { code, text }) }
  let after: () => void = () => undefined
  machine.onLaunch = (fn) => { after = fn }
  socket.on('message', (data) => {
    const message = JSON.parse(String(data)) as Sent
    if (message.requestId === undefined) return
    if (message.kind === 'check' && onCheck !== undefined) return void socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: message.requestId, ok: true, result: { check: onCheck(message as unknown as Record<string, unknown>) } }))
    if (message.kind !== 'launch') return void socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: message.requestId, ok: true, result: {} }))
    machine.launches.push(message)
    after()
    if (failing !== null) {
      const error = failing
      failing = null
      return void socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: message.requestId, ok: false, error: { code: error.code, message: error.text } }))
    }
    const record = { threadId: message.threadId, subjectKey: message.launch?.subjectKey ?? '', kind: message.launch?.kind ?? 'start', commandId: message.requestId, branch: message.worktree?.branch ?? null, createdAt: NOW, attemptedAt: NOW, sentAt: NOW, attempts: 1, step: 'thread', errorCode: null, errorText: null }
    socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: message.requestId, ok: true, result: { threadId: message.threadId, launch: record } }))
  })
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: id, agentVersion: '0', t3EnvironmentId: environmentId, bootId: `boot-${id}`, lastSeq: 0, ...(onCheck === undefined ? {} : { commandKinds: ['check'] }) }))
  socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads }))
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const page = (await (await fetch(`${hub.url}/api/threads?$limit=100`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json()) as { data?: Array<{ machineId: string }> }
    if ((page.data ?? []).some((t) => t.machineId === id)) break
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return machine
}

interface RigOptions {
  maxThreads?: number
  /** Slots kept for James's own threads (docketship#2951); default 0, so these tests count the whole cap. */
  reserveSlots?: number
  autostart?: boolean
  /** The lease check; default held. */
  holds?: () => Promise<boolean>
  /** A store another hub already uses. */
  raw?: StateStore
  /** The hub store to start over; default a fresh in-memory one. A second hub over the same state store passes the first hub's store. */
  hubStore?: HubStore
  builtRunners?: Set<AutomationClass>
  /** reqts/adopt-orphan-issues.md: stories 7 to 10 have no epic, so the `adopt-orphan` rule sees them. Absent: they sit under an open epic #1 that lists them, so only autostart's cases launch. */
  orphans?: boolean
  /** Issues added to the mirror beside stories 7 to 10. */
  extraIssues?: MirrorIssue[]
  launchRulesWired?: boolean
  /** Wraps the seeded store the hub uses, to inject a store failure. */
  wrap?: (store: StateStore) => StateStore
  /** The hub's clock in ms; default fixed at NOW. */
  now?: () => number
  /** The hub's log. */
  log?: (line: string) => void
  /** The hub's `gh`; default none. */
  gh?: { run: (args: readonly string[], opts?: { env?: NodeJS.ProcessEnv }) => Promise<{ stdout: string; stderr: string }> }
  /** The hub's App token broker; default none. */
  broker?: TokenBroker
  /** The agent serves `check` and answers with this report. */
  onCheck?: (message: Record<string, unknown>) => Record<string, unknown>
}

async function rig(options: RigOptions = {}) {
  const raw = options.raw ?? createMemoryStateStore()
  const hubStore = options.hubStore ?? openHubStore({ path: ':memory:' })
  if (options.raw === undefined) {
    const mirror = createHubMirrorStore(hubStore, () => undefined)
    const stories = [7, 8, 9, 10].map(issue)
    const epic: MirrorIssue = { ...issue(1), title: 'EPIC: all', labels: [{ name: 'epic', color: '0e8a16' }], parent: null }
    const issues = [...(options.orphans === true ? stories.map((story) => ({ ...story, parent: null })) : [epic, ...stories]), ...(options.extraIssues ?? [])]
    await mirror.saveIssues(REPO, issues, issues.map((i) => i.number), [])
    await mirror.savePrs(REPO, [], [], [])
    await mirror.saveMeta(REPO, META)
  }
  const policy = { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autostart: options.autostart === false ? null : { max: 3, labels: ['approved'] } } } }
  const hub = await startHubServer({
    // docketship#2703: the launch runner takes its rows from the hub store's row feed.
    hubStore,
    port: 0, token: TOKEN, version: 'test', store: options.wrap?.(raw) ?? raw, repos: () => [REPO], log: options.log ?? (() => undefined), ledgerPollMs: 20, allowCommands: true, now: options.now ?? (() => Date.parse(NOW)),
    rows: { now: () => new Date(NOW), policy: () => policy },
    automationOwner: { holds: options.holds ?? (async () => true) },
    automationTickMs: 3_600_000,
    ...(options.gh === undefined ? {} : { gh: options.gh }),
    ...(options.broker === undefined ? {} : { broker: options.broker }),
    ...(options.builtRunners === undefined ? {} : { builtRunners: options.builtRunners }),
    launch: {
      defaultMachine: 'beta',
      config: {
        default: { modelSelection: SONNET, runtimeMode: 'full-access', interactionMode: 'default', baseBranch: 'develop' },
        projects: {},
        providers: [{ instanceId: 'claudeAgent', label: 'Claude', models: [{ model: 'claude-sonnet-5-5', label: 'Sonnet' }] }],
        maxThreads: options.maxThreads ?? 4,
      },
    },
  } as unknown as Parameters<typeof startHubServer>[0]) as RunningHub & { launchRunner?: { pass(): Promise<{ launched: string[]; drained: string[] }> } }
  hubs.push(hub)
  if (options.raw === undefined) await putPrefs(raw, 'settings:thread-limits', { total: { reserveSlots: options.reserveSlots ?? 0 } })
  // beta runs story 8, so one thread is running.
  const beta = await connect(hub, 'beta', 'env-beta', [threadOf(8, 'p-beta')], options.onCheck)
  return { hub, raw, hubStore, ledger: createHubLedgerStore(raw, hubStore, () => undefined), beta, pass: () => hub.launchRunner!.pass() }
}

const sharedLaunch = (story: number, attemptedAt: string, owner = 'venus') => ({ threadId: `thr-other-${story}`, subjectKey: `story:acme/other#${story}`, kind: 'start', createdAt: attemptedAt, attempts: 1, attemptedAt, errorCode: null, errorText: null, dismissedAt: null, autostart: true, owner })
/** A write of the shared limits keeps `total.reserveSlots` at 0, so a test that sets its own `total` block still counts the whole cap. */
const putPrefs = (raw: StateStore, key: string, value: unknown) => {
  const held = key === 'settings:thread-limits' ? { ...(value as Record<string, unknown>), total: { reserveSlots: 0, ...((value as { total?: object }).total ?? {}) } } : value
  return raw.putRecords('prefs', { [key]: { value: JSON.stringify(held) } })
}

describe('hub launch class (docketship#2259)', () => {
  // docketship#4620: the server hands the launch class the proof read, on the gh login.
  it('reads the done-when status on the App installation token and records ok, with no parking comment, for three post-merge starts with no outcome (#4620)', async () => {
    const sha = 'e'.repeat(40)
    const calls: string[] = []
    const statusTokens: Array<string | undefined> = []
    const broker: TokenBroker = { kind: 'app', tokenFor: async () => 'ghs_installation', cachedTokenFor: () => 'ghs_installation' }
    const status = { context: 'docketship/done-when', state: 'success', description: '1 passed', targetUrl: null, createdAt: '2026-11-06T09:00:05Z', updatedAt: '2026-11-06T09:00:05Z' }
    const gh = {
      run: async (args: readonly string[], opts?: { env?: NodeJS.ProcessEnv }) => {
        calls.push(args.join(' '))
        const reads = args.some((a) => a.startsWith(`repos/${REPO}/commits/${sha}/status?`))
        if (reads) statusTokens.push(opts?.env?.GH_TOKEN)
        return { stdout: reads ? JSON.stringify(status) : args.includes('view') ? '{}' : '', stderr: '' }
      },
    }
    const { ledger, pass } = await rig({ autostart: false, gh, broker })
    const writer = createAutomationWriter(ledger)
    const subject = `pr:${REPO}#50`
    await writer.record('intent-50', { threadId: subject, rule: 'post-merge-intent', key: sha, value: JSON.stringify({ repo: REPO, pr: 50, repoDir: '/work/app' }), at: iso('2026-11-06T08:59:00Z') })
    for (const [n, started] of ['2026-11-06T09:00:00Z', '2026-11-06T09:50:00Z', '2026-11-06T10:40:00Z'].entries()) await writer.record(`start-${n}`, { threadId: subject, rule: 'post-merge', key: sha, value: null, at: iso(started) })
    const outcomes = async () => Object.values(await ledger.getAllRecords('automation')).map((r) => r as { rule: string; key: string; value: string | null }).filter((r) => r.rule === 'post-merge' && r.key === sha && r.value !== null).map((r) => r.value)
    for (let attempt = 0; attempt < 100 && (await outcomes()).length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 30))
      await pass()
    }
    expect(await outcomes()).toEqual(['ok'])
    expect(statusTokens).toEqual(['ghs_installation'])
    expect(calls.filter((c) => c.startsWith('pr comment'))).toEqual([])
    expect(calls.filter((c) => c.includes('needs-decision'))).toEqual([])
  })

  it('posts the comment of a post-merge check reply once on the merged PR (#4840)', async () => {
    const sha = 'f'.repeat(40)
    const comment = `docketship done-check at \`${sha}\` (node 24): 0 passed, 1 failed, 0 unrunnable of 1\n\n- [ ] **fail**: exit 1\n`
    const writes: string[][] = []
    const gh = {
      run: async (args: readonly string[]) => {
        if (args[0] === 'pr' && args[1] === 'comment') writes.push([...args])
        return { stdout: args.includes('view') ? '{}' : '', stderr: '' }
      },
    }
    const checked: unknown[] = []
    const { ledger, pass } = await rig({
      autostart: false, gh,
      onCheck: (message) => {
        checked.push([message.check, message.pr, message.sha])
        return { passed: false, code: 1, sha, description: '0 passed, 1 failed', comment, closingIssueNumbers: [] }
      },
    })
    await createAutomationWriter(ledger).record('intent-50', { threadId: `pr:${REPO}#50`, rule: 'post-merge-intent', key: sha, value: JSON.stringify({ repo: REPO, pr: 50, repoDir: '/work/app' }), at: iso('2026-11-06T11:59:00Z') })
    for (let attempt = 0; attempt < 100 && writes.length === 0; attempt += 1) {
      await pass()
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
    expect(checked[0]).toEqual(['post-merge', 50, sha])
    expect(writes[0]).toEqual(['pr', 'comment', '50', '--repo', REPO, '--body', comment])
    // One comment for each reply: a red run is sent again, and no reply is posted twice.
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(writes.filter((w) => w.at(-1) === comment)).toHaveLength(checked.length)
  })

  // docketship#167: a merge dry-runs the open stories whose Done-when cites a path it changed, once, and parks a "looks done" question on the ones that pass.
  describe('looks-done after a merge (#167)', () => {
    const sha = '1'.repeat(40)
    const cited = (item: string): string => `## Done when\n\n${item}\n\n## Won't\n\n- Nothing.\n`
    const stories: Record<number, string> = {
      11: cited('- `cmd:` `./check.sh src/core/a.ts` exits 0'),
      12: cited('- `cmd:` `./check.sh src/core/a.ts` exits 0'),
      13: cited('- `cmd:` `./check.sh src/core/a.ts` exits 0\n- `owner:` open the card'),
      14: cited('- `cmd:` `./check.sh src/other/b.ts` exits 0'),
    }
    const extra = Object.entries(stories).map(([n, body]) => ({ ...issue(Number(n)), body }))
    const reports: Record<number, Record<string, unknown>> = {
      11: { passing: ['cmd: `./check.sh src/core/a.ts` exits 0'], failing: [], notRun: [], ownerOpen: [] },
      12: { passing: [], failing: ['cmd: `./check.sh src/core/a.ts` exits 0'], notRun: [], ownerOpen: [] },
      13: { passing: ['cmd: `./check.sh src/core/a.ts` exits 0'], failing: [], notRun: [], ownerOpen: ['open the card'] },
    }

    async function afterMerge() {
      const patches: Array<{ issue: number; body: string; fields: string[] }> = []
      const labels: number[] = []
      const comments: Array<{ issue: number; body: string }> = []
      const closed: number[] = []
      const dryRuns: number[] = []
      const gh = {
        run: async (args: readonly string[]) => {
          const [verb, path] = [args[0], String(args[1])]
          if (verb === 'pr' && args[1] === 'view') return { stdout: JSON.stringify({ closingIssuesReferences: [] }), stderr: '' }
          if (verb === 'issue' && args[1] === 'comment') {
            const bodyAt = args.indexOf('--body')
            comments.push({ issue: Number(args[2]), body: bodyAt >= 0 ? String(args[bodyAt + 1]) : '' })
            return { stdout: '', stderr: '' }
          }
          if (verb === 'issue' && args[1] === 'close') {
            closed.push(Number(args[2]))
            return { stdout: '', stderr: '' }
          }
          if (verb === 'api' && path === `repos/${REPO}/pulls/50/files`) return { stdout: 'src/core/a.ts\nREADME.md\n', stderr: '' }
          const issueRoute = /^repos\/acme\/app\/issues\/(\d+)(\/labels)?$/.exec(path)
          if (verb === 'api' && issueRoute !== null) {
            const number = Number(issueRoute[1])
            if (issueRoute[2] !== undefined) {
              labels.push(number)
              return { stdout: '', stderr: '' }
            }
            const fields = args.filter((a) => a.startsWith('-') || a.startsWith('body='))
            if (args.includes('PATCH')) {
              patches.push({ issue: number, body: String(args.find((a) => a.startsWith('body='))), fields })
              return { stdout: '', stderr: '' }
            }
            return { stdout: JSON.stringify({ body: stories[number] ?? '' }), stderr: '' }
          }
          return { stdout: args.includes('view') ? '{}' : '', stderr: '' }
        },
      }
      const r = await rig({
        autostart: false, gh, extraIssues: extra,
        onCheck: (message) => {
          if (message.check !== 'looks-done') return { passed: true, code: 0, sha, description: '1 passed', comment: null, closingIssueNumbers: [] }
          const story = Number(message.story)
          dryRuns.push(story)
          const report = reports[story] ?? { passing: [], failing: [], notRun: [], ownerOpen: [] }
          const failing = (report.failing as string[]).length > 0
          return { passed: !failing, code: failing ? 1 : 0, sha, description: 'dry run', comment: null, closingIssueNumbers: [], looksDone: report }
        },
      })
      await createAutomationWriter(r.ledger).record('intent-50', { threadId: `pr:${REPO}#50`, rule: 'post-merge-intent', key: sha, value: JSON.stringify({ repo: REPO, pr: 50, repoDir: '/work/app' }), at: iso('2026-11-06T11:59:00Z') })
      for (let attempt = 0; attempt < 100 && (closed.length < 1 || dryRuns.length < 3); attempt += 1) {
        await r.pass()
        await new Promise((resolve) => setTimeout(resolve, 30))
      }
      return { r, patches, labels, comments, closed, dryRuns }
    }

    it('dry-runs each open story whose Done-when cites a changed path, once, auto-closes stories whose items all passed, and parks nothing when failing or open owner items remain', async () => {
      const { r, patches, labels, comments, closed, dryRuns } = await afterMerge()
      expect(dryRuns).toEqual([11, 12, 13])
      expect(closed).toEqual([11])
      expect(comments.map((c) => c.issue)).toEqual([11])
      expect(comments[0]?.body).toContain(sha)
      // A failing item (#12) and a story with an unmet owner: item (#13) park no card and close nothing.
      expect(patches).toEqual([])
      expect(labels).toEqual([])
      // One dry run for each story and merge: later passes send none.
      for (let attempt = 0; attempt < 5; attempt += 1) {
        await r.pass()
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      expect(dryRuns).toEqual([11, 12, 13])
      expect(closed).toEqual([11])
    })
  })

  // docketship#2951: the reserve is slots for James's own threads, which automation never fills.
  it('(#2951) withholds the reserve from autostart: maxThreads 4, one thread running and a reserve of 2 start one story, where a reserve of 0 starts two', async () => {
    const r = await rig({ reserveSlots: 2 })
    await r.pass()
    expect(r.beta.launches).toHaveLength(1)
  })

  it('autostarts an eligible story once while the lease is held, and writes its shared launch record with autostart', async () => {
    const r = await rig()
    const first = await r.pass()
    const launched = r.beta.launches.map((l) => l.launch?.subjectKey)
    // The repo allows 3 threads and story 8 runs, so two more start.
    expect(launched).toHaveLength(2)
    expect(new Set(launched).size).toBe(2)
    expect(first.launched.sort()).toEqual([...launched].sort())
    await r.pass()
    expect(r.beta.launches).toHaveLength(2)
    const stored = await r.ledger.getAllRecords('launch')
    expect(stored[launched[0] as string]).toMatchObject({ autostart: true })
  })

  it('(reqts/adopt-orphan-issues.md) builds the ready story with the one free slot and adopts the on-hold orphan in no pass that slot is needed', async () => {
    // maxThreads 2 with story 8 running leaves one slot. Stories 7, 9 and 10 sit under epic #1; issue 20 is on hold and in no epic.
    const orphan: MirrorIssue = { ...issue(20), labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }, { name: 'on-hold', color: 'cccccc' }], parent: null }
    const r = await rig({ maxThreads: 2, extraIssues: [orphan] })
    await r.pass()
    expect(r.beta.launches.map((l) => l.launch?.kind)).toEqual(['start'])
    expect(r.beta.launches.map((l) => l.launch?.subjectKey)).not.toContain(keyOf(20))
    const records = (await r.ledger.getAllRecords('automation')) as Record<string, { rule?: string }>
    expect(Object.values(records).filter((a) => a.rule === 'adopt-orphan')).toEqual([])
  })

  it('(reqts/adopt-orphan-issues.md) adopts an on-hold orphan when a slot is left after autostart', async () => {
    const orphan: MirrorIssue = { ...issue(20), labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }, { name: 'on-hold', color: 'cccccc' }], parent: null }
    const r = await rig({ maxThreads: 4, autostart: true, extraIssues: [orphan] })
    await r.pass()
    expect(r.beta.launches.map((l) => l.launch?.subjectKey)).toContain(keyOf(20))
  })

  // The hub log of 2026-11-19 held 14,926 "recommendation write ... not launched: text: Invalid input" lines and 0 launches: `admits` dropped `flags.text`, so the `answer-with-text` body failed validation on every pass.
  it('launches one Answer thread for an idle story with a parked question, through the real admission: the admit call carries the rule\'s text', async () => {
    const asked: MirrorIssue = { ...issue(20), labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }, { name: 'needs-decision', color: 'cccccc' }], body: `${issue(20).body}\n## Parked\n- Which backoff should the retry use, 1 s or 2 s?\n` }
    const logs: string[] = []
    const r = await rig({ maxThreads: 4, extraIssues: [asked], log: (line) => logs.push(line) })
    await r.pass()
    expect(logs.filter((l) => l.includes('not launched'))).toEqual([])
    expect(r.beta.launches.filter((l) => l.launch?.kind === 'answer').map((l) => l.launch?.subjectKey)).toEqual([keyOf(20)])
  })

  it('launches one Answer thread that asks for the recommendation, through the real admission, for an owner-only parked question', async () => {
    const asked: MirrorIssue = { ...issue(20), labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }, { name: 'needs-decision', color: 'cccccc' }], body: `${issue(20).body}\n## Parked\n- Has a mechanical engineer reviewed the new L2L channel diameters?\n` }
    const logs: string[] = []
    const r = await rig({ maxThreads: 4, extraIssues: [asked], log: (line) => logs.push(line) })
    await r.pass()
    expect(logs.filter((l) => l.includes('not launched'))).toEqual([])
    const sent = r.beta.launches.filter((l) => l.launch?.kind === 'answer')
    expect(sent.map((l) => l.launch?.subjectKey)).toEqual([keyOf(20)])
    expect(sent[0]?.brief).toMatch(/Claude recommends <option>/)
  })

  it('counts a launch as launched when only its autostart-launch count record fails to write', async () => {
    const failing = (store: StateStore): StateStore => new Proxy(store, {
      get(target, prop, receiver) {
        const value: unknown = Reflect.get(target, prop, receiver)
        if (prop === 'putRecords' && typeof value === 'function') {
          return (set: string, ...rest: unknown[]) => (set.endsWith('autostart-launch') ? Promise.reject(new Error('store blip')) : Reflect.apply(value, target, [set, ...rest]))
        }
        return value
      },
    })
    const r = await rig({ wrap: failing })
    const first = await r.pass()
    expect(r.beta.launches).toHaveLength(2)
    expect(first.launched).toHaveLength(2)
    await r.pass()
    expect(r.beta.launches).toHaveLength(2)
  })

  it('does nothing while the hub does not hold the lease', async () => {
    const r = await rig({ holds: async () => false })
    expect(await r.pass()).toEqual({ launched: [], drained: [] })
    expect(r.beta.launches).toEqual([])
  })

  it('stops launching once the lease flips mid-pass', async () => {
    let held = true
    const r = await rig({ holds: async () => held })
    r.beta.onLaunch(() => { held = false })
    await r.pass()
    expect(r.beta.launches).toHaveLength(1)
  })

  it('counts the hourly autostart limit over the shared ledger, so launches from another machine use it up', async () => {
    const r = await rig()
    await putPrefs(r.raw, 'settings:thread-limits', { total: { autostartsPerHour: 2 } })
    // One launch by another machine's bridge, 10 minutes ago, leaves one autostart of the total of two.
    await r.ledger.putRecords('launch', { 'story:acme/other#1': sharedLaunch(1, iso('2026-11-06T11:50:00Z')) })
    await r.pass()
    expect(r.beta.launches).toHaveLength(1)
  })

  it('ignores a shared autostart launch older than an hour', async () => {
    const r = await rig()
    await putPrefs(r.raw, 'settings:thread-limits', { total: { autostartsPerHour: 2 } })
    await r.ledger.putRecords('launch', { 'story:acme/other#1': sharedLaunch(1, iso('2026-11-06T10:50:00Z')) })
    await r.pass()
    expect(r.beta.launches).toHaveLength(2)
  })

  it('takes the thread cap from the shared store', async () => {
    const r = await rig()
    // Story 8 runs; a total cap of 2 leaves one slot, where the config's 4 would leave two.
    await putPrefs(r.raw, 'settings:thread-limits', { total: { maxThreads: 2 } })
    await r.pass()
    expect(r.beta.launches).toHaveLength(1)
  })

  it('a second hub runner over the same store does not launch what the first launched', async () => {
    const a = await rig()
    // The two hubs stand for two processes over one store pair; the second leaves the close of the shared hub store to the first.
    const b = await rig({ raw: a.raw, hubStore: { ...a.hubStore, close: () => undefined } })
    await Promise.all([a.pass(), b.pass()])
    const keys = [...a.beta.launches, ...b.beta.launches].map((l) => l.launch?.subjectKey)
    expect(keys).toHaveLength(2)
    expect(new Set(keys).size).toBe(2)
  })

  it('drains a queued press when the shared cap has room, and removes it from the queue', async () => {
    const r = await rig({ autostart: false })
    await putQueuedPress(r.raw, keyOf(7), { op: 'start', requestId: 'req-q7' }, 'bridge-x', Date.parse(NOW) - 60_000)
    await announceQueueChange(r.raw, keyOf(7))
    const out = await r.pass()
    expect(out.drained).toEqual([keyOf(7)])
    expect(r.beta.launches.map((l) => l.launch?.subjectKey)).toEqual([keyOf(7)])
    expect(queueKeysOf(await r.raw.getAllRecords(START_QUEUE_SET))).toEqual([])
  })

  it('leaves a queued press waiting while the shared cap is full', async () => {
    const r = await rig({ autostart: false, maxThreads: 1 })
    await putQueuedPress(r.raw, keyOf(7), { op: 'start', requestId: 'req-q7' }, 'bridge-x', Date.parse(NOW) - 60_000)
    await announceQueueChange(r.raw, keyOf(7))
    expect((await r.pass()).drained).toEqual([])
    expect(r.beta.launches).toEqual([])
    expect(queueKeysOf(await r.raw.getAllRecords(START_QUEUE_SET))).toEqual([keyOf(7)])
  })

  it('the launch verb takes the thread cap from the stored limits, so it launches what the runner picked', async () => {
    // The config allows one thread and story 8 runs. The stored machine block allows 3, so both picks launch; a verb that read the config cap would queue them.
    const r = await rig({ maxThreads: 1 })
    await putPrefs(r.raw, 'settings:thread-limits:beta', { maxThreads: 3 })
    const out = await r.pass()
    expect(r.beta.launches).toHaveLength(2)
    expect(out.launched).toHaveLength(2)
    expect(queueKeysOf(await r.raw.getAllRecords(START_QUEUE_SET))).toEqual([])
  })

  it('refuses an autostart launch verb call while the hub no longer holds the launch lease, and sends no agent command', async () => {
    let held = true
    const r = await rig({ holds: async () => held })
    held = false
    const res = await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(keyOf(7))}:start`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ autostart: true }) })
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(r.beta.launches).toEqual([])
    expect(await r.ledger.getAllRecords('launch')).toEqual({})
  })

  it('counts each autostart launch of a story, not one shared record per story', async () => {
    const r = await rig()
    await putPrefs(r.raw, 'settings:thread-limits', { total: { autostartsPerHour: 3 } })
    // Story 7 launched twice in the last hour (the shared launch set keeps only its newest), and the shared autostart log holds both.
    await r.ledger.putRecords('launch', { [keyOf(7)]: { ...sharedLaunch(7, iso('2026-11-06T11:50:00Z')), threadId: 'thr-b', subjectKey: keyOf(7) } })
    await r.raw.putRecords('autostart-launch', {
      'thr-a': { threadId: 'thr-a', subjectKey: keyOf(7), machine: 'venus', attemptedAt: iso('2026-11-06T11:40:00Z') },
      'thr-b': { threadId: 'thr-b', subjectKey: keyOf(7), machine: 'venus', attemptedAt: iso('2026-11-06T11:50:00Z') },
    })
    await r.pass()
    // The total of 3 less 2 counted launches leaves one start.
    expect(r.beta.launches).toHaveLength(1)
  })

  it('charges the hub machine rate with that machine launches only, and the total rate with every machine', async () => {
    const r = await rig()
    await putPrefs(r.raw, 'settings:thread-limits:beta', { autostartsPerHour: 2 })
    // Three launches by venus use none of beta's rate of 2.
    await r.raw.putRecords('autostart-launch', Object.fromEntries([1, 2, 3].map((n) => [`thr-v${n}`, { threadId: `thr-v${n}`, subjectKey: `story:acme/other#${n}`, machine: 'venus', attemptedAt: iso('2026-11-06T11:50:00Z') }])))
    await r.pass()
    expect(r.beta.launches).toHaveLength(2)
    // The launches the hub just made are written to the log under the hub machine, so the next pass finds beta's rate used up.
    await r.pass()
    expect(r.beta.launches).toHaveLength(2)
    const log = Object.values(await r.raw.getAllRecords('autostart-launch')) as Array<{ machine: string }>
    expect(log.filter((e) => e.machine === 'beta')).toHaveLength(2)
  })

  it('the hub holds the launch lease it took for the registered runner', async () => {
    const store = createMemoryStateStore()
    const hub = createHubOwnerLeases({ store, holder: 'hub', classes: ['launch'], runners: REGISTERED_RUNNERS })
    expect(hub.refused()).toEqual([])
    await hub.tick()
    expect(await hub.holds('launch')).toBe(true)
  })

  it('the hub takes the launch lease once the launch runner is built', async () => {
    const built = new Set<AutomationClass>()
    const r = await rig({ builtRunners: built })
    expect(built.has('launch')).toBe(true)
    const owner = createHubOwnerLeases({ store: r.raw, holder: 'hub-built', classes: ['launch'], runners: REGISTERED_RUNNERS, canRun: (cls) => built.has(cls) })
    await owner.tick()
    expect(await owner.holds('launch')).toBe(true)
    expect(owner.refused()).toEqual([])
    await owner.releaseAll()
  })

  it('launches a repo cleanup thread for stories with no Done-when, records the covered stories in its launch args, and does not launch it twice', async () => {
    const bare = { ...issue(11), body: 'A story with no sections.', labels: [{ name: 'story', color: '0e8a16' }] }
    const r = await rig({ extraIssues: [bare], maxThreads: 6 })
    await r.pass()
    const cleanups = r.beta.launches.filter((l) => l.launch?.kind === 'cleanup')
    expect(cleanups).toHaveLength(1)
    expect(cleanups[0]?.launch?.subjectKey).toBe(keyOf(11))
    expect(cleanups[0]?.worktree?.branch).toBe('cleanup/records')
    expect(cleanups[0]?.brief).toContain('#11')
    const stored = (await r.ledger.getAllRecords('launch'))[keyOf(11)] as { kind: string; args?: { overrides?: { cleanup?: Array<{ key: string }> } } }
    expect(stored.kind).toBe('cleanup')
    expect(stored.args?.overrides?.cleanup?.map((row) => row.key)).toEqual([keyOf(11)])
    await r.pass()
    expect(r.beta.launches.filter((l) => l.launch?.kind === 'cleanup')).toHaveLength(1)
  })

  // docketship#2744: a cleanup launch failed with `internal` while T3 was down; only config faults were covered again after the pause, so the story sat on "Start failed" for two days.
  describe('a cleanup launch the agent answered with a failure', () => {
    /** The first pass's cleanup launch fails with `code`. The hub's record of it is then dated `minutesAgo` minutes before the rows' clock, as the hub's own timer leaves it, and a second pass runs. Returns the cleanup launches the agent saw. */
    const failedThenPass = async (code: string, minutesAgo: number) => {
      const bare = { ...issue(11), body: 'A story with no sections.', labels: [{ name: 'story', color: '0e8a16' }] }
      const r = await rig({ extraIssues: [bare], maxThreads: 6 })
      r.beta.failNext(code, 'the agent hit an error the hub has no code for')
      await r.pass()
      expect(r.beta.launches.filter((l) => l.launch?.kind === 'cleanup')).toHaveLength(1)
      const stored = (await r.ledger.getAllRecords('launch'))[keyOf(11)] as Record<string, unknown>
      expect(stored.errorCode).toBe(code)
      const at = new Date(Date.parse(NOW) - minutesAgo * 60_000).toISOString()
      // The hub reads launch records through its dual-write store, so the aged record goes in the way the hub's own launch verbs write one.
      const writer = createHubLedgerStore(r.raw, r.hubStore, () => undefined)
      await writer.putRecords('launch', { [keyOf(11)]: { ...stored, attemptedAt: at, createdAt: at } })
      await announceLedgerChange(writer, 'launch', keyOf(11))
      await new Promise((resolve) => setTimeout(resolve, 300))
      await r.pass()
      return r.beta.launches.filter((l) => l.launch?.kind === 'cleanup').length
    }

    it.each(['internal', 't3-unreachable'])('with %s is launched again once the 30-minute pause has passed', async (code) => {
      expect(await failedThenPass(code, 31)).toBe(2)
    })

    it('with internal is not launched again inside the pause', async () => {
      expect(await failedThenPass('internal', 5)).toBe(1)
    })

    // docketship#2744: RETRY_OP had no `cleanup` entry, so a person's Retry on the failed cleanup answered 409 "has no failed launch to retry".
    it('answers a Retry with the row and dismisses the failed record', async () => {
      const bare = { ...issue(11), body: 'A story with no sections.', labels: [{ name: 'story', color: '0e8a16' }] }
      const r = await rig({ extraIssues: [bare], maxThreads: 6 })
      r.beta.failNext('internal', 'the agent hit an error the hub has no code for')
      await r.pass()
      const rowUrl = `${r.hub.url}/api/rows/${encodeURIComponent(keyOf(11))}`
      const row = async () => (await (await fetch(rowUrl, { headers: { Authorization: `Bearer ${TOKEN}` } })).json()) as { presentation: { actions: Array<{ op: string }> } }
      expect((await row()).presentation.actions.map((a) => a.op)).toContain('retry')
      const sent = r.beta.launches.length
      const res = await fetch(`${rowUrl}:retry`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: '{}' })
      expect(res.status).toBe(200)
      expect(r.beta.launches).toHaveLength(sent)
      const stored = (await r.ledger.getAllRecords('launch'))[keyOf(11)] as { dismissedAt: string | null }
      expect(stored.dismissedAt).not.toBeNull()
      expect((await row()).presentation.actions.map((a) => a.op)).not.toContain('retry')
    })
  })})

// docketship#2500: the machine's agent reports its 1-minute load average with its resources; the runner and the launch verb wait while it is above the machine's limit.
describe('the hub waits for the agent-reported load to fall (docketship#2500)', () => {
  const sample = (loadOne: number) => ({ kind: 'samples', resources: { sampledAt: Date.parse(NOW), cpuUtilization: 0.5, cpuCount: 12, availableMemoryBytes: 8e9, totalMemoryBytes: 32e9, loadOne } })
  const settle = () => new Promise((resolve) => setTimeout(resolve, 80))

  it('autostarts nothing while beta reports a load above twice its 12 cores, and starts once it reports less', async () => {
    const r = await rig()
    r.beta.send(sample(40))
    await settle()
    expect((await r.pass()).launched).toEqual([])
    expect(r.beta.launches).toEqual([])
    r.beta.send(sample(5))
    await settle()
    expect((await r.pass()).launched).toHaveLength(2)
  })

  it('leaves a queued press waiting under load, and drains it once the load falls', async () => {
    const r = await rig({ autostart: false })
    await putQueuedPress(r.raw, keyOf(7), { op: 'start', requestId: 'req-q7' }, 'bridge-x', Date.parse(NOW) - 60_000)
    await announceQueueChange(r.raw, keyOf(7))
    r.beta.send(sample(40))
    await settle()
    expect((await r.pass()).drained).toEqual([])
    expect(queueKeysOf(await r.raw.getAllRecords(START_QUEUE_SET))).toEqual([keyOf(7)])
    r.beta.send(sample(5))
    await settle()
    expect((await r.pass()).drained).toEqual([keyOf(7)])
  })

  it('queues a person\'s Start on POST /api/rows/{id}:start while the load is above the limit, and launches nothing', async () => {
    const r = await rig({ autostart: false })
    r.beta.send(sample(40))
    await settle()
    const res = await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(keyOf(7))}:start`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: '{}' })
    expect(res.status).toBeLessThan(300)
    expect(r.beta.launches).toEqual([])
    expect(queueKeysOf(await r.raw.getAllRecords(START_QUEUE_SET))).toEqual([keyOf(7)])
  })

  // docketship#2684: replaces the bridge's load-gate-api.test.ts 'a Start press at a load above the limit is queued, and a tick launches it once the load drops' (deleted with the actions route, #2273).
  it('answers a person\'s Start over the load limit as a queued Start, and the drain launches it once the load drops', async () => {
    const r = await rig({ autostart: false })
    r.beta.send(sample(40))
    await settle()
    const res = await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(keyOf(7))}:start`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: '{}' })
    expect(res.status).toBe(200)
    // The answer is the row, reading Queued with Cancel primary, as a Start queued at the thread cap reads (row-queue-cap.test.ts).
    expect(((await res.json()) as { key: string; presentation: { label: string; primary: string } }).presentation).toMatchObject({ label: expect.stringMatching(/^Queued/), primary: 'cancel' })
    expect(r.beta.launches).toEqual([])
    expect(queueKeysOf(await r.raw.getAllRecords(START_QUEUE_SET))).toEqual([keyOf(7)])
    expect((await r.pass()).drained).toEqual([])
    r.beta.send(sample(5))
    await settle()
    expect((await r.pass()).drained).toEqual([keyOf(7)])
    expect(r.beta.launches.map((l) => l.launch)).toEqual([{ subjectKey: keyOf(7), kind: 'start' }])
    expect(queueKeysOf(await r.raw.getAllRecords(START_QUEUE_SET))).toEqual([])
  })
})

describe('an autostart whose thread never appears (docketship#3072)', () => {
  it('frees the launch:auto claim once the thread is overdue, so the next pass launches the story again, and logs the failure with the machine in the hub log and the row log', async () => {
    let clock = Date.parse(NOW)
    const lines: string[] = []
    const r = await rig({ now: () => clock, log: (line) => lines.push(line) })
    const first = await r.pass()
    expect(first.launched).toHaveLength(2)
    expect(r.beta.launches).toHaveLength(2)
    // The fake machine never lists the launched threads, and the launch records are dismissed as the orphan heal does (through the dual-write store, the hub's only writer of launch records), so each row reads Ready again with no thread.
    const ledgerWriter = createHubLedgerStore(r.raw, r.hubStore, () => undefined)
    for (const key of first.launched) {
      const record = (await r.ledger.getAllRecords('launch'))[key] as { threadId: string }
      expect(await dismissSharedLaunch(ledgerWriter, key, record.threadId, NOW)).toBe(true)
      await announceLedgerChange(ledgerWriter, 'launch', key)
    }
    for (const key of first.launched) {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const row = (await (await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(key)}`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json()) as { state: { kind: string } }
        if (row.state.kind !== 'busy') break
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    }
    // Inside the listing window the launch still counts as running, so nothing starts again.
    clock += 60_000
    expect((await r.pass()).launched).toEqual([])
    expect(r.beta.launches).toHaveLength(2)
    // Past the window the rows still show no thread: the claim is freed, the failure is logged, and the same stories launch again at the same issue revision.
    clock += 180_000
    const third = await r.pass()
    // The repo's cap of 3 counts the relaunched story's new Starting row and its unseen launch, so one story starts on this pass; every story it starts is one the first pass launched.
    expect(third.launched).toHaveLength(1)
    expect(first.launched).toContain(third.launched[0])
    expect(r.beta.launches).toHaveLength(3)
    for (const key of first.launched) {
      const failedAt = lines.findIndex((line) => line.includes(`hub launch: autostart ${key} failed:`) && line.includes('beta') && line.includes('no thread'))
      expect(failedAt).toBeGreaterThanOrEqual(0)
      // Inside the window the held claim still blocks the pick; once the failure is logged, no later line reports the claim as held.
      expect(lines.slice(failedAt).some((line) => line.includes(`autostart ${key} not launched`) && line.includes('already claimed'))).toBe(false)
      const log = (await (await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(key)}/log`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json()) as { entries: Array<{ layer: string; kind: string; entry: { op?: string; actor?: string; outcome?: string; error?: string } }> }
      const failed = log.entries.filter((e) => e.layer === 'action' && e.entry.outcome === 'failed')
      expect(failed).toHaveLength(1)
      expect(failed[0]?.entry).toMatchObject({ op: 'start', actor: 'autostart' })
      expect(failed[0]?.entry.error).toContain('beta')
    }
  })
})
