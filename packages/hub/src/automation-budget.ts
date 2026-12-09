// docketship#2258 (reqts/hub-automation.md, story 6): the hub runs the budget class while it holds `automation:owner:budget`.
// The class is the bridge's provider guard (`guardActions`, src/core/provider-guard.ts) and budget-stop (`overBudgetHit`, packages/hub/src/automation/perform.ts), fed with the hub's inputs:
// threads from the agent link, issues from the hub's mirror, the shared ledger, and the shared story-budget store. Effects are agent link commands (interrupt, settle, message)
// plus the same `automation` records the bridge writes, so a bridge reads them through the merged ledger.
// Settle class (#2283) pieces this file uses: the `settle` command carries `rule: 'settle-guard'`; `stop-wakes` follows a settle-guard, only to an agent that serves it (`AgentLink.serves`);
// serve.ts adds 'budget' to `builtRunners` where it builds this runner, so the hub takes the lease only when the runner exists.
//   - guard-ask records carry `messageId: null`: the link's reply (`ReplyResultSchema`) carries no T3 message id (the agent makes it in packages/agent/src/commands.ts), so the hub dedupes by the question's key.
import { createLoopStarter, type StartLoop } from './jittered-loop.ts'
import type { GitHubPort } from '../../../src/ports/index.ts'
import type { StoryBudget } from '../../../src/budget/story-budget.ts'
import { guardActions, type GuardInput } from '../../../src/core/provider-guard.ts'
import { stopWakesFailures } from '../../../src/core/message-rules.ts'
import type { AutomationAction, AutomationRecord, GithubSnapshot, LedgerSnapshot, SubjectKey, ThreadFacts } from '../../../src/core/model.ts'
import { allLaunches } from './launch-lists.ts'
import { profileFor, type ProviderProfile } from '../../../src/core/provider-profile.ts'
import type { EffectClaims, EffectRef } from '../../../src/state/effect-claims.ts'
import { budgetStopRecorded, overBudgetHit, parkStoryMarker, readStoryTurnsFrom, recordRunHours, stoppableRunId, threadsByStory } from './automation/perform.ts'
import { describeHit } from '../../../src/budget/story-budget.ts'
import { isPinRefusal, resendDelivery, startDelivery, type DeliveryDeps, type SendHooks } from './automation-delivery.ts'
import type { AutomationWriter } from './row-thread-verbs.ts'
import type { ThreadsPort } from './agent-link.ts'
import { threadFactsOf } from './rows-service.ts'
import { scopedDueInput } from './automation-scope.ts'
import type { RowFeed } from './row-feed.ts'

/** The bridge's budget recheck period while a story run is going (`BUDGET_RECHECK_MS`, packages/hub/src/automation/perform.ts). */
const RECHECK_MS = 60_000
/** The feed consumer name of this runner: its own pending set, so the runners of one hub each see every changed subject. */
const FEED_CONSUMER = 'budget'

export interface BudgetRunnerOptions {
  /** #2584 P5: arms the repeating wake (random phase, jitter on each period). Default: real timers. A test passes a fake clock's starter. */
  startLoop?: StartLoop
  /** docketship#2337: the journal's hook for each delivery attempt and drop (`journal-writers.ts`). Absent: none is written. */
  journal?: DeliveryDeps['journal']
  /** The agent link: `list` for the thread facts, `command` for interrupt, settle and message. */
  threads: Pick<ThreadsPort, 'list' | 'command'>
  github(): Promise<GithubSnapshot> | GithubSnapshot
  /** docketship#2648: the guard and the budget stop read the threads of the subjects `rowFeed` names, of the subjects this runner owes work on, and of every live thread (a spend grows while a run goes, with no row change). */
  rowFeed: RowFeed
  /** Called with the subjects each pass evaluated. Tests count them. */
  onEvaluate?: (subjects: ReadonlySet<SubjectKey>) => void
  /** The merged shared ledger (the bridges' records and the hub's own). */
  ledger(): LedgerSnapshot
  /** The shared story-budget store, the bridge's `createStoryBudget` over the shared state store. */
  budget: Pick<StoryBudget, 'check' | 'spend' | 'recordRun' | 'recordRuns' | 'limits'>
  automation: AutomationWriter
  /** The `effect:` claims the bridge takes before each effect (src/state/effect-claims.ts); the hub takes the same keys, so a handover never double-acts. */
  claims: EffectClaims
  /** True while the store still names this hub the owner of the budget class (`HubOwnerLeases.holds('budget')`). Checked before each effect. */
  holds(): Promise<boolean>
  /** Writes the budget park's `needs-input` marker on the story. Without it a budget settle-guard is left to the bridges. */
  gh?: Pick<GitHubPort, 'run'>
  /** docketship#4213: called before a budget settle-guard parks the story, while its attempts still run; the park `budget.check` writes calls the same hook through its parker. */
  onBudgetStop?: (story: SubjectKey) => Promise<void>
  /** Whether the agent holding the thread names `kind` in its hello's `commandKinds` (`AgentLink.serves`). Absent: sent. */
  serves?: (threadId: string, kind: 'stop-wakes') => Promise<boolean>
  /** The model docketship sent a thread (the hub's `sent-model` record), as the bridge's `ledger.sentModel`. A thread with none was started by hand and is not guarded. */
  sentModel(threadId: string): Promise<{ instanceId: string; model: string } | undefined> | { instanceId: string; model: string } | undefined
  /** The provider profile of a sent model. Default: `profileFor`. */
  providerOf?: (sent: { instanceId: string; model: string }) => ProviderProfile
  now: () => Date
  newId: () => string
  warn: (message: string) => void
  log?: (message: string) => void
}

/** The rules this runner writes and retries. */
const OWN_RULES: ReadonlySet<string> = new Set(['settle-guard', 'guard-ask', 'budget-stop'])

/** The claim a guard action takes: a settle is kind `settle`, an ask gate turn is kind `wake`. */
const effectRefOf = (action: AutomationAction, record: { threadId: string; rule: string; key: string | null; value: string | null }): EffectRef => ({
  subject: action.subject,
  kind: action.rule === 'guard-ask' ? 'wake' : 'settle',
  instance: [record.threadId, record.rule, record.key ?? '', record.value ?? '', ''].join(':'),
})

const storyOf = (issues: GithubSnapshot['issues'], subject: SubjectKey): { repo: string; number: number } | null => {
  const found = issues.find((i) => i.key === subject && i.kind === 'story' && i.state === 'open')
  return found === undefined ? null : { repo: found.repo, number: found.number }
}

export function createBudgetRunner(options: BudgetRunnerOptions) {
  const { threads, budget, automation, now, newId, warn } = options
  const log = options.log ?? (() => undefined)
  /** Effects sent in this process, so one the shared ledger has not yet read back is not sent twice. */
  const sent = new Set<string>()
  let stopLoop: (() => void) | null = null
  let passing = false
  const retrying = new Set<string>()
  /** Subjects with a guard action due at the last pass: the next pass reads them again. */
  let carry = new Set<SubjectKey>()

  const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

  const delivery: DeliveryDeps = {
    claims: options.claims,
    journal: options.journal,
    holds: options.holds,
    now,
    put: (id, record) => automation.record(id, record),
    mark: (id, status, record) => automation.record(id, { ...record, status }),
    warn,
  }

  /** The send behind a pending record: a failure warns and leaves the record pending; a settle-guard is followed by its cleanup. */
  const hooksOf = (run: () => Promise<unknown>): SendHooks<unknown> => ({
    send: run,
    refusal: (error, { record }) => (record.rule === 'settle-guard' && isPinRefusal(error) ? `budget class: settle-guard for thread ${record.threadId} dropped: the agent refused it (${message(error)})` : null),
    onFailure: (error, { record }) => warn(`budget class: ${record.rule} for thread ${record.threadId} not sent, it stays pending: ${message(error)}`),
    afterSent: async (_value, { record }) => {
      if (record.rule === 'settle-guard') await stopWakes(record.threadId)
    },
  })

  /**
   * The bridge's order (`sendAfterRecord`): claim the effect, write the record `pending` with the action and claim in its payload, send, mark `sent`.
   * A failed send leaves the record `pending`; `retryPending` sends it again after the bridge's backoff, so a failure does not spend the rule. False when another holder has the claim.
   */
  /** `keep` holds the action's key so a later pass does not start it again; `sentOrRetrying` is false when the lease lapsed before the send, so nothing went out yet. */
  const effect = async (record: Omit<AutomationRecord, 'at' | 'status'>, run: () => Promise<unknown>, claimed?: { action: AutomationAction; ref: EffectRef }): Promise<{ keep: boolean; sentOrRetrying: boolean }> => {
    const result = await startDelivery(delivery, {
      effect: claimed?.ref ?? null,
      create: () => ({ id: newId(), record, ...(claimed === undefined ? {} : { payload: { action: claimed.action } }) }),
      ...hooksOf(run),
    })
    if (result.outcome === 'store-down') warn(`budget class: ${result.detail}; nothing sent`)
    const keep = result.outcome !== 'held' && result.outcome !== 'store-down'
    return { keep, sentOrRetrying: keep && result.outcome !== 'lost' }
  }

  /** The settle carries `rule: 'settle-guard'`, so the agent applies that rule's archive decision, not `settle-row`'s. */
  const settle = (threadId: string): Promise<unknown> => threads.command(threadId, 'settle', undefined, undefined, undefined, undefined, 'settle-guard')

  /** The bridge's `stopWakeSources` after a settle-guard. Sent only to an agent that serves `stop-wakes`; not guarded by `holds()`, since the settle is out and the next owner would not know to do it. A failure is warned and never undoes the settle. */
  const stopWakes = async (threadId: string): Promise<void> => {
    try {
      if (options.serves !== undefined && !(await options.serves(threadId, 'stop-wakes'))) {
        warn(`budget class: stop-wakes not sent for ${threadId}: the agent does not serve it`)
        return
      }
      const failed = stopWakesFailures((await threads.command(threadId, 'stop-wakes')).notes ?? [])
      if (failed.length > 0) warn(`budget class: stop-wakes for ${threadId} left a check-back: ${failed.join('; ')}`)
    } catch (error) {
      warn(`budget class: stop-wakes for ${threadId} failed: ${message(error)}`)
    }
  }

  /** The send a pending record of this runner's rules stands for, or null when the record carries too little to rebuild it. */
  const sendOf = (record: AutomationRecord): (() => Promise<unknown>) | null => {
    const action = record.payload?.action
    if (record.rule === 'budget-stop') return () => threads.command(record.threadId, 'interrupt')
    if (record.rule === 'guard-ask' && action?.rule === 'guard-ask') return () => threads.command(record.threadId, 'message', action.text)
    if (record.rule === 'settle-guard') return () => settle(record.threadId)
    return null
  }

  /** The bridge's `retryPending` for this runner's records: after the backoff a pending record is sent again while its claim is still the holder's; one spent its attempts is dropped. */
  async function retryPending(ledger: LedgerSnapshot): Promise<void> {
    // docketship#2633: a writer that keeps the pending index lists only the records still pending.
    for (const record of automation.pending === undefined ? ledger.automation : await automation.pending()) {
      const id = record.commandId
      if (record.status !== 'pending' || !OWN_RULES.has(record.rule) || id === undefined) continue
      const run = sendOf(record)
      let mine = false
      try {
        const result = await resendDelivery(delivery, record, id, {
          // The bridge's order: a spent record is dropped whatever its backoff.
          before: async () => (run === null || retrying.has(id) ? 'skip' : 'go'),
          after: async () => {
            retrying.add(id)
            mine = true
            return 'go'
          },
          ...hooksOf(run ?? (async () => undefined)),
        })
        if (result.outcome === 'stop') return
      } finally {
        if (mine) retrying.delete(id)
      }
    }
  }

  /** `budget.check` parks the story on GitHub, so the lease is checked right before it; a lost lease reads as no hit. */
  const parkOnlyHolding: Pick<StoryBudget, 'check' | 'spend' | 'limits'> = {
    limits: budget.limits,
    spend: (story) => budget.spend(story),
    check: async (story, check) => ((await options.holds()) ? budget.check(story, check) : null),
  }

  async function pass(): Promise<void> {
    if (passing || !(await options.holds())) return
    await options.claims.retryReleases()
    passing = true
    try {
      // The feed is drained only by a pass that holds the lease, so a subject taken here is evaluated here; a pass that fails keeps them for the next one.
      const batch = await options.rowFeed.take(FEED_CONSUMER)
      const working = new Set([...batch.subjects, ...carry])
      carry = new Set(working)
      const held = await threads.list()
      const facts = held.map(threadFactsOf)
      const github = await options.github()
      const ledger = options.ledger()
      const scope = scopedDueInput({ at: now(), threads: facts, github, ledger }, working, options.rowFeed.rowOf, { live: true })
      options.onEvaluate?.(scope.subjects)
      const { bound, allThreads } = scope.input
      const providers = new Map<string, ProviderProfile>()
      for (const thread of held) {
        if (!allThreads.has(thread.threadId)) continue
        const sentModel = thread.settledAt === null ? await options.sentModel(thread.threadId) : undefined
        if (sentModel !== undefined) providers.set(thread.threadId, (options.providerOf ?? profileFor)(sentModel))
      }
      const launches = allLaunches(ledger)
      const input: GuardInput = { bound, allThreads, launches, automation: ledger.automation, issues: github.issues, providers }
      const storyTurns = await readStoryTurnsFrom(budget, warn, input)
      const actions = guardActions({ ...input, storyTurns })
      for (const action of actions) await guard(action, ledger, github.issues)
      carry = new Set(actions.map((a) => a.subject))
      await recordRunHours(budget, warn, bound)
      await stopOverBudgetRuns(bound, ledger)
      await retryPending(ledger)
    } finally {
      passing = false
    }
  }

  async function guard(action: AutomationAction, ledger: LedgerSnapshot, issues: GithubSnapshot['issues']): Promise<void> {
    if (action.rule === 'guard-ask') {
      const key = `guard-ask:${action.threadId}:${action.key}`
      if (sent.has(key) || ledger.automation.some((r) => r.rule === 'guard-ask' && r.threadId === action.threadId && r.key === action.key && r.status !== 'dropped')) return
      if (!(await options.holds())) return
      sent.add(key)
      try {
        const record = { threadId: action.threadId, rule: 'guard-ask' as const, key: action.key, value: null, messageId: null }
        const asked = await effect(record, () => threads.command(action.threadId, 'message', action.text), { action, ref: effectRefOf(action, record) })
        if (asked.sentOrRetrying) log(`budget class: ask gate denied the question of thread ${action.threadId}`)
        if (!asked.keep) sent.delete(key)
      } catch (error) {
        sent.delete(key)
        warn(`budget class: ask gate for thread ${action.threadId} not sent: ${message(error)}`)
      }
      return
    }
    if (action.rule !== 'settle-guard') return
    const key = `settle-guard:${action.threadId}`
    if (sent.has(key)) return
    const issue = action.guard === 'budget' ? storyOf(issues, action.subject) : null
    if (action.guard === 'budget') {
      // A budget settle parks the story first, as the bridge does; without a GitHub port the hub leaves the settle to the bridges.
      if (options.gh === undefined || issue === null) return
    }
    if (!(await options.holds())) return
    sent.add(key)
    try {
      if (issue !== null) await options.onBudgetStop?.(action.subject)
      if (issue !== null && options.gh !== undefined && (await parkStoryMarker(options.gh, issue.repo, issue.number, `${action.reason} (thread ${action.threadId})`)) === 'changed') {
        sent.delete(key)
        return
      }
      // The park took time: the lease is checked again right before the settle.
      if (!(await options.holds())) {
        sent.delete(key)
        return
      }
      const record = { threadId: action.threadId, rule: 'settle-guard' as const, key: action.guard, value: action.reason, messageId: null }
      const settled = await effect(record, () => settle(action.threadId), { action, ref: effectRefOf(action, record) })
      if (settled.sentOrRetrying) log(`budget class: settled thread ${action.threadId} (${action.guard}: ${action.reason})`)
      if (!settled.keep) sent.delete(key)
    } catch (error) {
      sent.delete(key)
      warn(`budget class: guard settle of thread ${action.threadId} failed: ${message(error)}`)
    }
  }

  async function stopOverBudgetRuns(bound: ReadonlyMap<SubjectKey, readonly ThreadFacts[]>, ledger: LedgerSnapshot): Promise<void> {
    for (const [subject, group] of threadsByStory(bound)) {
      for (const thread of group) {
        const runId = stoppableRunId(thread)
        const key = `budget-stop:${thread.threadId}:${runId ?? ''}`
        if (runId === null || sent.has(key) || budgetStopRecorded(ledger.automation, thread.threadId, runId)) continue
        try {
          const hit = await overBudgetHit(parkOnlyHolding, subject)
          if (hit === null || !(await options.holds())) continue
          sent.add(key)
          await effect({ threadId: thread.threadId, rule: 'budget-stop', key: runId, value: subject, messageId: null }, () => threads.command(thread.threadId, 'interrupt'))
          log(`budget class: ${subject.slice('story:'.length)}: ${describeHit(hit)}; run ${runId} of thread ${thread.threadId} interrupted`)
        } catch (error) {
          sent.delete(key)
          warn(`budget class: story budget for ${subject}: run ${runId} of thread ${thread.threadId} not stopped: ${message(error)}`)
        }
      }
    }
  }

  const runner = {
    /** One pass over the hub's inputs; it does nothing while the hub does not hold the budget lease. */
    pass,
    /** Runs a pass now and every minute (the bridge's recheck period). A failed pass is reported and the loop goes on. */
    start(): void {
      if (stopLoop !== null) return
      const run = (): void => void pass().catch((error: unknown) => warn(`budget class: pass failed: ${message(error)}`))
      run()
      stopLoop = (options.startLoop ?? createLoopStarter())(run, RECHECK_MS)
    },
    close(): void {
      stopLoop?.()
      stopLoop = null
    },
  }
  return runner
}
