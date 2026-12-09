import type { ActionTarget } from '../../packages/hub/src/rows/action-target.js'
import type { LaunchOp } from '../core/action-spec.js'
import type { FollowUpModel } from './follow-up-model.js'
import type { Launcher } from './launcher.js'
import type { Ledger } from './ledger.js'
import { createAnswerer, createApprover, createDefiner, createDiscusser, createFixer, createReproducer, createReviewer, createRetrier, createStarter, createStartNew, createThreadOnThis, createTurnSender, createUnblocker, createVerifier } from './runners.js'
import type { StarterDeps, StartOverrides, ThreadResult } from './start.js'
import type { GitHubPort } from '../ports/index.js'

/** One launch press: the option's row, the launch overrides, and (answer-with-text only) the text the owner typed. */
type Launch = (option: ActionTarget, overrides?: StartOverrides, text?: string) => Promise<ThreadResult>

/** docketship#1483: every launch op but `start-now`, which replays a queued press through `perform` and has no launcher of its own. */
export type SpecOp = Exclude<LaunchOp, 'start-now'>

/** What `perform` runs for each launch op. An op the map lacks answers 501 ("not wired on this bridge"). */
type Launchers = Partial<Record<SpecOp, Launch>>

/** What the launch factories share: one starter deps literal and one launcher, so one repo lock and one ledger order every launch. */
interface LaunchContext {
  deps: StarterDeps
  launcher: Launcher
  ledger: Pick<Ledger, 'latest'>
  /** #813: the model a typed answer to a live thread runs with. */
  followUpModel?: FollowUpModel
  /** INBOX-8 (#27): the Fix brief reads failing checks and merged PRs through this `gh`. */
  fixGh?: Pick<GitHubPort, 'run'>
  /** SPEND-8 and #96: one line per Start naming the runner and the model. */
  log?(line: string): void
}

interface LaunchSpecBase {
  /** #515: after a launch that opened a new thread, the page brings the thread to the front of T3. */
  focus: boolean
  /** #313: the launch opens a new thread beside the row's own, so it takes a slot even on a busy row. */
  newThread: boolean
  /** Retry repeats the failed record as it ran, so it takes no overrides. */
  overrides: 'requested' | 'none'
}

/** An op that opens a thread. `branchPrefix` names its worktree branch (`<prefix>/<id>-<title>`) and keeps it apart from the other buttons' worktrees on the same row. */
interface ThreadSpec extends LaunchSpecBase {
  branchPrefix: string
  /** Builds the op's launcher. `built` holds the launchers made so far. */
  factory(context: LaunchContext, built: Launchers, branchPrefix: string): Launch
}

/** An op that repeats a failed launch record on that record's own branch, so it has no prefix of its own. */
interface RepeatSpec extends LaunchSpecBase {
  branchPrefix: null
  /** Builds the op's launcher. `built` holds the launchers made so far; Retry reads Start new from it when it runs. */
  factory(context: LaunchContext, built: Launchers): Launch
}

type LaunchSpec = ThreadSpec | RepeatSpec

/** docketship#1404: one row per launch op; a new launch button is one row here and one `LaunchOp`. */
export const LAUNCH_SPEC: Record<SpecOp, LaunchSpec> = {
  start: {
    branchPrefix: 'story',
    factory: ({ deps, log }, _built, branchPrefix) => {
      const startStory = createStarter(deps, branchPrefix)
      return async (option, overrides) => {
        const result = await startStory(option, overrides)
        // SPEND-8: one line per Start; the reason is policy text.
        log?.(`start ${option.id}: runner=${result.runner ?? 'local'} reason=${result.reason ?? 'n/a'}`)
        // #96: one line per Start naming the model and where it came from; absent on an existing thread.
        if (result.model !== undefined) {
          log?.(`start ${option.id}: model=${result.model.model} instance=${result.model.instanceId} source=${result.model.source}${result.model.policyMiss === undefined ? '' : ` policy=${result.model.policyMiss}`}`)
        }
        return result
      }
    },
    focus: false,
    newThread: false,
    overrides: 'requested',
  },
  'start-new': { branchPrefix: 'story', factory: ({ deps }, _built, branchPrefix) => createStartNew(deps, branchPrefix), focus: false, newThread: true, overrides: 'requested' },
  retry: {
    branchPrefix: null,
    factory: ({ launcher, ledger }, built) => {
      const retrier = createRetrier(launcher, { ledger, startNew: async (option) => built['start-new']!(option) })
      return (option) => retrier(option)
    },
    focus: false,
    newThread: true,
    overrides: 'none',
  },
  answer: { branchPrefix: 'answer', factory: ({ deps }, _built, branchPrefix) => createAnswerer(deps, branchPrefix), focus: true, newThread: false, overrides: 'requested' },
  'answer-with-text': {
    branchPrefix: 'answer',
    factory: ({ deps, followUpModel }, _built, branchPrefix) => {
      const send = createTurnSender({ ...deps, ...(followUpModel === undefined ? {} : { followUpModel }) }, branchPrefix)
      return (option, overrides, text) => send(option, text ?? '', overrides)
    },
    focus: false,
    newThread: false,
    overrides: 'requested',
  },
  review: { branchPrefix: 'review', factory: ({ deps }, _built, branchPrefix) => createReviewer(deps, branchPrefix), focus: false, newThread: false, overrides: 'requested' },
  define: { branchPrefix: 'define', factory: ({ deps }, _built, branchPrefix) => createDefiner(deps, branchPrefix), focus: false, newThread: false, overrides: 'requested' },
  repro: { branchPrefix: 'repro', factory: ({ deps }, _built, branchPrefix) => createReproducer(deps, branchPrefix), focus: false, newThread: false, overrides: 'requested' },
  approve: { branchPrefix: 'approve', factory: ({ deps }, _built, branchPrefix) => createApprover(deps, branchPrefix), focus: false, newThread: false, overrides: 'requested' },
  verify: { branchPrefix: 'verify', factory: ({ deps }, _built, branchPrefix) => createVerifier(deps, branchPrefix), focus: false, newThread: false, overrides: 'requested' },
  unblock: { branchPrefix: 'unblock', factory: ({ deps }, _built, branchPrefix) => createUnblocker(deps, branchPrefix), focus: false, newThread: false, overrides: 'requested' },
  fix: { branchPrefix: 'fix', factory: ({ deps, fixGh }, _built, branchPrefix) => createFixer({ ...deps, ...(fixGh === undefined ? {} : { gh: fixGh }) }, branchPrefix), focus: false, newThread: false, overrides: 'requested' },
  // docketship#3266: Discuss in T3 on a card with no thread. A card with a thread opens that thread; the hub answers it without launching (packages/hub/src/row-launch-verbs.ts). docketship#5024: a thread it starts comes forward, as Thread on this's does.
  discuss: { branchPrefix: 'discuss', factory: ({ deps }, _built, branchPrefix) => createDiscusser(deps, branchPrefix), focus: true, newThread: false, overrides: 'requested' },
  'thread-on-this': { branchPrefix: 'thread', factory: ({ deps }, _built, branchPrefix) => createThreadOnThis(deps, branchPrefix), focus: true, newThread: false, overrides: 'requested' },
}

