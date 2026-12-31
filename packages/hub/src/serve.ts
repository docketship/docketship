// #2061: `docketship hub serve`. The hub on a real port over a shared state store, fed by the GitHub relay. Every dependency is injected; the CLI entry
// (cli-main.ts) builds the real ones. The hub runs no automation and makes no GitHub write: its only GitHub traffic is a read on an App installation token.
// `source` (the relay) is absent by default: until the cutover the bridge owns the webhook session. The cutover moves webhooks to the hub.
import type { ReadinessReport } from '../../../src/readiness/checks.js'
import type { LiveProbes } from '../../../src/readiness/probes.js'
import { randomUUID } from 'node:crypto'
import type { MemoryPressure } from '@docketship/contracts'
import { hostname } from 'node:os'
import type { Viewer } from '../../../src/core/addressee.ts'
import { attemptIndexOfSubject, storyOfSubject } from '../../../src/core/attempt-launch.ts'
import type { Server } from 'node:http'
import type { Socket } from 'node:net'
import { NotFound, Unavailable } from '@feathersjs/errors'
import { createRelayHealth } from '../../../src/github-app/relay-health.ts'
import type { TokenBroker } from '../../../src/github-app/token-broker.ts'
import { tokenWriteGh } from '../../../src/github-app/app-write-gh.ts'
import { deployWaitKeeper } from '../../../src/core/deploy-wait.ts'
import type { MirrorIssue, MirrorPr } from '../../../src/github-mirror/types.ts'
import { closingIssuesFromBody } from '../../../src/github-mirror/closing-keywords.ts'
import { createHealth, type Health } from '../../../src/core/health.ts'
import type { PolicySnapshot, RepoPolicy, Row } from '../../../src/core/model.ts'
import type { PolicyValues } from '../../../src/policy/keys.ts'
import type { HubStore } from '../../../src/ports/hub-store.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import type { Delivery, DeliverySource } from '../../../src/producer/runtime/deliveries.ts'
import type { StateStore } from '../../../src/state/state-store.ts'
import { isLiveRun, isSubagentDone, prKeyOf } from '../../../src/core/model.ts'
import { allLaunches, launchedThreadIds, startedLaunches } from './launch-lists.ts'
import { syncThreadLaunches } from './thread-launches.ts'
import { parseRepoOrder } from '../../../src/core/story-order.ts'
import { STORY_ORDER_PREFIX } from '../../../src/util/pref-keys.ts'
import { createParkedReader, type ParkedReader } from './parked.ts'
import { createPostMergeGh } from './post-merge-github.ts'
import { closeIssue } from '../../../src/github-writes/issue-actions.ts'
import { createLoopStarter, realLoopTimers, type LoopTimers } from './jittered-loop.ts'
import { createAgentLink, DEFAULT_COMMAND_TIMEOUT_MS, type AgentLinkOptions } from './agent-link.ts'
import { createLiveInputsWatch, type LiveInputsWatch } from './live-inputs.ts'
import { createWakeBus } from './live-events.ts'
import { createHubApp, type HubOptions } from './app.ts'
import { createHubGithub, GH_SIGNED_OUT, type HubGithubOptions } from './github.ts'
import { claimStuckHook, isThisHub } from './claim-stuck.ts'
import { createCiStartupFailure, type FinishedCheckSuite } from './ci-startup-failure.ts'
import { createClosedStoryFollowUp } from './closed-story-follow-up.ts'
import { createClosedWithOpenPr, type ClosedStory } from './closed-with-open-pr.ts'
import { createEpicClosedUnverified } from './epic-closed-unverified.ts'
import { ruleVersionOf } from './owner-only-version.ts'
import { createAnswerPass, type AnswerPass, type AnswerPassOptions } from './answer-pass.ts'
import { createAsks, type Asks } from './ask-service.ts'
import { createParkWaiting, type ParkWaiting } from './park-waiting.ts'
import { createReleases, type ReleaseSources } from './release.ts'
import { createReleaseSources } from './release-sources.ts'
import { isBug, tierOf } from '../../../src/core/bug-budget.ts'
import { askSubjectOf } from '../../../src/core/answer-pass.ts'
import { createQuestionOnClosedStory, type QuestionOnClosedStory } from './question-on-closed-story.ts'
import { createHubHeal } from './heal.ts'
import { createEpicPhaseLog, createEpicPhaseSync, EPIC_PHASE_LOG_SET, readEpicPhaseRows } from './epic-phase.ts'
import { createMergeStalled, stalledMergesOf } from './merge-stalled.ts'
import { createRowDeadlines } from './row-deadlines.ts'
import { createBatchCheckProgress } from './batch-check-progress.ts'
import { createHubResource, type HubResourceOptions } from './hub-resource.ts'
import type { HeapReader } from './hub-resource-live.ts'
import { createPromotionCap, type OpenedPr } from './promotion-cap.ts'
import { createPublicRedact, type DeliveredText, type ReadIssues } from './public-redact.ts'
import type { OutboundLeakOptions } from '../../../src/core/outbound-leak.ts'
import { stuckWritesWith } from './stuck-automation.ts'
import { createIssueStale, type MergedPr } from './issue-stale.ts'
import { createLessonCredit, ghMergedPrFacts } from './lesson-credit.ts'
import { createMergeLanding } from './merge-landing.ts'
import { createClearDay } from './clear-day.ts'
import { createRecurring, createRecurringFiler } from './recurring.ts'
import { createStatusReview } from './status-review.ts'
import type { NightlyEvals } from './nightly-evals.ts'
import { errorMessage } from '../../../src/util/errors.ts'
import { readStatusReviewSetting, reviewStalls, STATUS_REVIEW_KEY, STATUS_REVIEW_RULE, type ReviewStall, type StatusReviewInput, type StatusReviewRow } from '../../../src/core/status-review.ts'
import { createQueueEjected } from './queue-ejected.ts'
import { createMergeFreeze } from './merge-freeze.ts'
import { readAutoMergeAllowed, readQueueState, readWorkflowChange } from './github-read/github-reads.ts'
import { createMergeRefusalClear } from './merge-refusal-clear.ts'
import { createMerger } from '../../../src/github-writes/merge-pr.ts'
import { livePreMerge } from '../../../src/github-writes/pre-merge-live.ts'
import { createMergerGh } from './row-github-verbs.ts'
import { guardRecordFinal } from './record-final.ts'
import type { StartedBy } from '../../../src/usage/owner-reserve.ts'
import { createAutomationWriter, writableAutomationStore, createHubLedger, readOnlyView, unionRepos, writableSets } from './ledger-sync.ts'
import { readAllSharedRowLog, readSharedRowLog } from './rows/shared-row-log.ts'
import { rowFlowReader } from './flow-service.ts'
import { rowPathReader } from './row-path-service.ts'
import { rowLogSubjectOf, type Cause } from './rows/row-log.ts'
import { rowLoggedAutomation } from './row-log-automation.ts'
import { commentBodyOf, isMarkerComment } from './marker-comment.ts'
import { completedCheckOf, storiesClosedBy, storiesClosedByAny } from './ci-check.ts'
import { withKeyPrefix } from './prefixed-store.ts'
import { readSharedSentModel, THREAD_LAUNCH_SET } from '../../../src/launch/shared-ledger.ts'
import { createStoreSentModels, pendingSentModels } from './launch-model.ts'
import { createAdoptedPruner } from './adopted-prune.ts'
import { createRowLogWrites, createRowWrites } from './row-writes.ts'
import { isAuditBranch, launchDriftedAudits, type AuditLaunchPlan } from './audit-launch.ts'
import { auditGitHub, measureAuditScores } from './audit-scores.ts'
import type { EvalNightReport } from '../../../src/core/eval-scores.ts'
import { measureSourcedScores, type CloudBilling, type SlopSource, type SourcedRepo, type TranscriptSource } from './audit-sources.ts'
import { createScorecard, scorecardGitHub } from './scorecard.ts'
import type { ScorecardDeps } from './scorecard-service.ts'
import { readRowLogArchive, type ArchivedEntry } from './rows/row-log-archive.ts'
import { readSharedPrefs } from './settings-services.ts'
import { ModelSelectSchema } from '../../../src/config/config.ts'
import { MODEL_SELECT_KEY } from '../../../src/model-select/store.ts'
import { DEFAULT_THRESHOLD } from '../../../src/model-select/table.ts'
import { createSharedReviewed } from '../../../src/state/shared-reviewed.ts'
import { createPressPass, createPressStore, PRESS_SET } from './carried-press-hub.ts'
import { createFlaggedCards, FLAGGED_SET } from './flag-card.ts'
import { createHubLedgerStore } from './hub-ledger-store.ts'
import { createHubThreadStore } from './hub-thread-store.ts'
import { createIncrementalDerive } from './incremental-derive.ts'
import { createRowFeed } from './row-feed.ts'
import { createStateThreadStore } from './thread-store.ts'
import { createMachineTokens } from './machine-tokens.ts'
import { createHubUsageSalt } from './usage-salt.ts'
import { createJournal, createNodeJournalFiles, type Journal } from './journal.ts'
import { NEW_OWNER_KIND, OLD_OWNER_KIND, rewriteOwnerKind } from './owner-kind-rewrite.ts'
import { createJournalWriters, ruleInputsOf, type JournalWriters } from './journal-writers.ts'
import type { AutomationWriter } from './row-thread-verbs.ts'
import { bind, subjectOf as subjectOfThreadId } from '../../../src/core/work.ts'
import { readOnlyStoryBudget, sentModelProfiles, type AutomationSources } from './automation-world.ts'
import type { AutomationClass } from '../../core/src/automation-owner.ts'
import { cancelledStoryWith, createSettleRunner } from './automation-settle.ts'
import { createCurator, type CuratorOptions } from './curator.ts'
import { createOutcomeFold } from './story-outcome-fold.ts'
import { ciRerunWith } from './ci-rerun.ts'; import { prUpdateWith } from './pr-update-branch.ts'
import { buildLacksWith } from './build-lacks.ts'
import { ownRepo } from '../../../src/core/own-repo.ts'
import { createBudgetRunner } from './automation-budget.ts'
import { createEffectClaims, type ClaimInspection } from '../../../src/state/effect-claims.ts'
import { createStoryBudget, issueParker, storyBudgetFromPrefs, type StoryBudget } from '../../../src/budget/story-budget.ts'
import { parkIssue, rewriteIssueBody } from '../../../src/github-writes/park-issue.ts'
import { answerLooksDoneQuestions, answerPostMergeQuestions, postMergeFixAnswer, type ParkQuestion } from '../../../src/core/park-question.ts'
import { createGithubRunner, missingGithubInputs, type GithubInputs } from './automation-github.ts'
import { createPostMergeTrigger, type HubGithubInputs } from './github-inputs-live.ts'
import { createStaleChecksRecovery } from './stale-checks-recovery.ts'
import { usagePace } from '../../../src/limits/usage-pace.ts'
import { autostartBudgetNow, createLaunchRunner } from './automation-launch.ts'
import { createLessonAutoPromote, type PromoteThreadPlan } from './lesson-auto-promote.ts'
import { lessonPolicyOf } from '../../../src/core/lesson.ts'
import type { LaunchAnswer } from './row-launch-verbs.ts'
import { createAgentCheck } from './agent-check.ts'
import { readCommitStatuses } from './github-read/commit-statuses.ts'
import { laneOfInstance } from '../../../src/model-select/quota.ts'
import { createMessageRunner, missingMessageInputs, type MessageInputs, type MessagePass } from './automation-message.ts'
import { pendingRequestThreads, scheduledTaskThreads } from './agent-link.ts'
import { readPrChecks, readPrState, readRefState, readRelatedSubjects, readSubjectState } from './github-read/pr-state.ts'
import { setStoryStatusAsync } from '../../../src/producer/picker/issue-marker-write.ts'
import { UNDELIVERED_WAKE_REASON } from '../../../src/core/model.ts'
import { profileFor } from '../../../src/core/provider-profile.ts'
import { DEFAULT_MAX_THREADS } from '../../../src/launch/start-queue.ts'
import type { HeldThread } from './thread-store.ts'
import { noRoomReason, pickLaunchMachine, type MachineCandidate } from './launch-machine.ts'
import { createPendingStarts } from './pending-starts.ts'
import { autostartThreadCap, effectiveLimits, localThreadCap, parkAfterMinutesOf, type EffectiveLimits } from '../../../src/limits/effective.ts'
import { loadHoldOf, type LoadReading } from '../../../src/limits/load-gate.ts'
import { limitsFromPrefs } from '../../../src/limits/store.ts'
import { readGithubSnapshot } from './mirror-snapshot.ts'
import { ghMergedPrs } from './bug-service.ts'
import { createEnvFeeds, developHeadOf } from './env-feeds.ts'
import { threadFactsOf } from './rows-service.ts'
import { createPrCommentHook, type PrComment } from './pr-comment.ts'
import { createReviewerReplyHook, issueCommentsReader, reviewerLabelWriter, type HeldStory, type ReviewerReply } from './reviewer-reply.ts'
import { createFrameSamples } from './frame-samples.ts'
import type { StoredAccountUsage } from '../../../src/usage/store.ts'
import { machinesDownOf } from './env-service.ts'

const HUB_LOOPBACK_HOST = '127.0.0.1'

/** docketship#2500: a machine's reported load counts for this long; an agent that stopped reporting (it ended, or lost the link) holds nothing back after it. The agent reports every 10 s. */
/** docketship#424: the first held-story backfill runs a minute after start, so the mirror and the rows have loaded; later passes run every 6 hours. */
const REVIEWER_BACKFILL_FIRST_MS = 60_000
const REVIEWER_BACKFILL_EVERY_MS = 6 * 3_600_000
const LOAD_REPORT_MAX_AGE_MS = 120_000
/** docketship#145: the longest the rows stamp keeps a read of the launch runner's slot limits when no input of them moved. */
const FIX_SLOTS_WINDOW_MS = 10_000
/** A number for each usage list the samples hand out, so a stamp compares lists by identity: a collect pass hands out a new list. */
const usageIds = new WeakMap<object, number>()
let usageIdSeq = 0
const usageIdOf = (usage: readonly unknown[]): number => {
  let id = usageIds.get(usage)
  if (id === undefined) {
    usageIdSeq += 1
    id = usageIdSeq
    usageIds.set(usage, id)
  }
  return id
}

export interface HubServeOptions {
  /** The TCP port; 0 picks a free one. */
  port: number
  /** docketship#5177: the address to bind; undefined binds 127.0.0.1. `0.0.0.0` lets the LAN reach a hub with no tailnet, and loopback still reaches it. */
  host?: string
  /** The bearer token every /api request and agent link must carry. */
  token: string
  version: string
  /** docketship#2362: told by `POST /api/system:presence` whether an open page is visible. Absent: nothing reads it. */
  presence?: (clientId: string, visible: boolean) => void
  /** docketship#2363: the commit the hub was built from; `GET /api/system` reports it as `buildId`. */
  buildId?: string
  /** The shared store, as the bridge opens it. The hub prefixes every name it uses with `hub:`; pass it unprefixed. */
  store: StateStore
  /** The relay's deliveries; each one with an event and a state patch is applied to the mirror. Absent: the mirror changes only through gap reads. */
  source?: DeliverySource
  /** docketship#5123: the session file `source` signs in with; `system/health` reports it as `relay.sessionPath`. */
  relaySessionPath?: string
  /** docketship#3015: the relay owner lease behind `source`. `stop()` gives it back after the relay disconnects and before the store closes, since the release writes through that store. A failed release is logged and the stop continues. */
  relayLease?: { release(): Promise<void> }
  /** The App token broker behind `:token` and gap reads. Absent: `:token` answers 503 and reads run on the `gh` login (docketship#5156). Must be an `app` broker. */
  broker?: TokenBroker
  /** The `gh` runner a gap read goes through: on the broker's token for a repo it covers, else on the login. The write verbs run on it too. */
  gh?: Pick<GitHubPort, 'run'>
  /** docketship#5156: false gives the mirror no GitHub reader, so no backfill or gap read runs on `gh` (a gap read answers 503); a test rig that drives only the write verbs on `gh` sets it. Default true. */
  githubReads?: boolean
  /** The hub's own registry repos. The allowlist is these plus the repos of every connected machine's registry (#2072), read on every request. */
  repos: () => readonly string[]
  baseEnv?: NodeJS.ProcessEnv
  now?: () => number
  log: (message: string) => void
  rows?: HubOptions['rows']
  /** docketship#2359: what the page's settings reads take from outside the hub (`HubOptions.settings`); `readPrefs` defaults to the shared `prefs` set of `store`. */
  settings?: HubOptions['settings']
  /** docketship#2231: the launch verbs' settings (`HubOptions.launch`); `sentModels` defaults to a set in the hub's store. Needs `allowCommands` to run. */
  launch?: HubOptions['launch']
  /** docketship#4943: called once with the hub's sync reader of its stored usage readings (`FrameSamples.latestUsage`), so the launch's model selector reads the hub's usage before `claude-swap list`. */
  bindHubUsage?: (read: () => readonly StoredAccountUsage[]) => void
  /** The registry the hub's state store (opened with it) and GitHub backfill write to; `system/health` reports its down entries. Default: a new registry the backfill alone writes to. */
  health?: Health
  /** #2103: who is looking, for the rows' viewer rewrite; `rows.viewer` wins. Absent: rows stay as derived. */
  viewer?: () => Promise<Viewer | null> | Viewer | null
  /** Builds the policy snapshot's reader once the hub's GitHub reader exists, so it can read each repo's committed override file (`github.repoFile`). Wins over `rows.policy`. */
  policyFor?: (repoFile: (repo: string) => PolicyValues | null) => (() => PolicySnapshot) & { /** docketship#145: moves when the snapshot's content does; the rows stamp reads it in place of the snapshot. */ version?: () => number | string }
  /** Milliseconds between the ledger's safety reads of the bridges' shared store (#2072). A change the bridges name in `ledger:changes` is read at once through a blocking read (#2584 P5); this period covers a writer that names none. 0 reads the store once at start. Default 5 minutes. */
  ledgerPollMs?: number
  /** docketship#4178: how long the hub waits for an agent's reply to a command. Default `DEFAULT_COMMAND_TIMEOUT_MS`. */
  agentTimeoutMs?: number
  /** docketship#5321: how long a launch waits for the agent's reply, and again after each progress message. Default: 90 s. */
  agentLaunchTimeoutMs?: number
  /** docketship#4580: the timer behind that wait. Default: `setTimeout`. */
  agentClock?: AgentLinkOptions['commandClock']
  /** docketship#5006: the agent link's heartbeat: ping interval and the silence after which a machine's link is closed. Default 15 s and 45 s. */
  agentHeartbeat?: AgentLinkOptions['heartbeat']
  /** #2584 P5: the random source and scheduler every repeating loop of the hub uses (random phase at start, jitter on each period). Default: `Math.random` and unref'd `setTimeout`. */
  timers?: LoopTimers
  /** #2364: append the agents' activity and token samples to the shared `activity` log and `frame:token-samples` key. Default false: the bridges write both until #2368 deletes them, and a second writer counts each machine twice. */
  writeSamples?: boolean
  /** docketship#3318: the OpenRouter key's week so far, behind `GET /api/runway`'s `openrouter`. Absent: null. */
  openrouterBudget?: NonNullable<NonNullable<HubOptions['frame']>['openrouterBudget']>
  /** docketship#3444: milliseconds between the hub's usage passes (jittered). Default `DEFAULT_USAGE_PASS_MS`, the agents' 5-minute account report. */
  usagePassMs?: number
  /** docketship#3314: the hub's `usage.aliases` config, an account key to the name its stored usage readings carry. Absent: `Account N`. */
  usageAliases?: Readonly<Record<string, string>>
  /** docketship#409: the hub's `audits.bands` config, over the default band of each audit metric. Absent: every metric uses its default. */
  auditBands?: NonNullable<Parameters<typeof launchDriftedAudits>[0]['bands']>
  /** docketship#409: the text of the workspace's `audits/rules.md`, appended to every audit brief; null when the file does not exist. Absent: no rules text. */
  auditRules?: () => Promise<string | null>
  /** docketship#2951: the feeds behind the pace chips of `GET /api/env` that the hub's own mirror does not hold: when each PR merged, and the default-branch workflow runs. Absent: the hub reads both through its `gh` (`env-feeds.ts`, #2982); with no `gh` the merges chip reads `learning` and no CI chip shows. */
  env?: Pick<NonNullable<HubOptions['env']>, 'mergedAt' | 'mergedByRepo' | 'ciRuns'>
  /** docketship#2956: what the hub reads and writes for a release: each repo's develop facts, and the promotion PR it opens when the owner answers `Release`. Absent: the hub reads them through its own `gh` (`release-sources.ts`, #3027); with no `gh` there is no Release card and no held line. */
  release?: ReleaseSources
  /** docketship#2255: the hub's class owner leases; the settle runner passes only while `holds('settle')`. Absent: no class runs on the hub. */
  automationOwner?: { holds(cls: AutomationClass): Promise<boolean> }
  /** docketship#2255: filled with each class whose runner this hub built. Pass the same set to `createHubOwnerLeases` as `canRun: (cls) => built.has(cls)`. */
  builtRunners?: Set<AutomationClass>
  /**
   * docketship#2257: the inputs the GitHub class needs. The hub builds the github runner, and names it in `builtRunners` (so it takes the lease), only when every one is wired.
   * The hub wires the pending-request report from the agent link, the post-merge trigger (when `repoDirOf` is given) and the stale-checks recovery itself (a key given here, even as undefined, replaces it);
   * the caller wires `writableEpicIds` and `knownEpics` (`githubInputsOf`, `github-inputs-live.ts`). Absent: no github runner.
   */
  githubInputs?: HubGithubInputs
  /**
   * docketship#2256: the inputs the message class needs and the hub has no source for yet: the Wake text, the T3 message receipt and the ending-nudge switch. The hub wires the pending-request report from the agent link itself
   * (a key given here, even as undefined, replaces it). The hub builds the message runner, and names it in `builtRunners` (so it takes the lease), only when every input is wired and the hub has a `gh`.
   * `serve-live` wires none today, so the bridges keep running the class.
   */
  messageInputs?: { [K in keyof MessageInputs]?: MessageInputs[K] | undefined }
  /**
   * docketship#2700 (reqts/answer-pass.md): the model call of the answer pass. With it, a story thread's open question goes to one pass before it reaches the owner, unless the repo's owner-only list holds it. Needs `allowCommands` and a `gh`.
   * Absent: no pass, every question reaches the owner as before.
   */
  answerPass?: { answerer: AnswerPassOptions['answerer'] }
  /**
   * docketship#140: the masking options for text in a repo docketship files into publicly (`ownRepoOutboundGuard`), null for any other repo. With it, commands on and a `gh`, the hub masks private terms
   * in an own-repo issue body, PR body or comment within one delivery (`public-redact.ts`). Absent: nothing is masked after the write.
   */
  outboundGuard?: (repo: string) => OutboundLeakOptions | null
  /**
   * docketship#4072 (reqts/lessons.md § Curator): the inputs and model call of a settled thread's curator. With it, and a `hubStore`, each thread the settle class settles goes to one curator run that writes `proposed`
   * lessons. Absent: no curator run. The digest is `AgentLink.digest` (docketship#4221), read from the hub's own link; `serve-live` wires the model command and the PR facts (docketship#4222).
   */
  curator?: Pick<CuratorOptions, 'curator'> & {
    /** Replaces the digest read from the hub's own agent link (`AgentLink.digest`, docketship#4221); tests set it. */
    digest?: CuratorOptions['digest']
    /** The PR facts of a settled thread. `subject` is the subject the hub's ledger resolved for it (an adopted thread has no `dk.` id), or undefined. */
    facts: (threadId: string, subject?: string) => ReturnType<CuratorOptions['facts']>
  }
  /** docketship#2259: milliseconds between the launch runner's timed passes. Default 5 seconds. */
  automationTickMs?: number
  /** Whether the command verbs (thread commands, `:token`) run. Default false: a served hub is read-only until the cutover. */
  allowCommands?: boolean
  /** #2113: origins whose pages may read `/api` (`HubOptions.corsOrigins`). Default none. */
  corsOrigins?: readonly string[]
  /** #3301: origins the theme-report route answers CORS for (`HubOptions.t3Origins`). Default the T3 frame origins. */
  t3Origins?: readonly string[]
  /** #2358: the built picker page the hub serves beside `/api` (`HubOptions.page`). Default: none. */
  page?: HubOptions['page']
  /** docketship#5122: the probe of `store` that `system/health` serves, armed on the hub's loop; null where the store has none. Absent: reported as a memory store, up. */
  storeProbe?: NonNullable<HubOptions['health']>['store']
  /** docketship#133: runs the readiness check list once; `GET /api/system/readiness` serves the newest result, and the hub's loop runs it hourly. Absent: the route answers 404. */
  readiness?: (probes: Pick<LiveProbes, 'stalledMerges'>) => Promise<ReadinessReport>
  /** docketship#2124: the config's environment id -> label, for `system/health`'s `environmentLabels` (the bridge keys it the same way). Absent: each reported machine's label by its `machineId`. */
  environmentLabels?: () => Record<string, string>
  /** #2632: the staleness limit. A repo whose last read (good or failed) is newer than this is not read; a repo past it is read alone. Default 15 minutes. */
  backfillIntervalMs?: number
  /** #2632: milliseconds between the checks that pick the repos past the staleness limit; the first check runs at start. Default 1 minute. */
  backfillCheckMs?: number
  /** docketship#370: the repo and epic whose clear-day result the hub records (`clear-day.ts`). Needs commands on and a `gh`. Absent: the hub records nothing. */
  clearDay?: { repo: string; epic: number }
  /** docketship#370: milliseconds between two clear-day passes. Default `DEFAULT_CLEAR_DAY_CHECK_MS`. */
  clearDayCheckMs?: number
  /** docketship#3446: milliseconds between two looks for a question to park. Default `DEFAULT_PARK_CHECK_MS`. */
  parkCheckMs?: number
  /** docketship#5139: the period of the pass that merges carried Merge presses. Default 30 s. */
  pressPassMs?: number
  /** #2632: milliseconds a pass waits between one repo's read and the next. Default 5 seconds. */
  backfillSpacingMs?: number
  /** docketship#4018: `stop()` lets a `gh` call still running finish for this long, then aborts it (kills its child), so a read that takes minutes does not hold the process open. Default `STOP_GRACE_MS`. */
  stopGraceMs?: number
  /** #2632: the wait between two repo reads of a pass; a test injects one that resolves at once. Default `setTimeout`. */
  sleep?: (ms: number) => Promise<void>
  /** The issue and PR reads a backfill makes; a test injects fakes. Default: the picker's own reads. */
  readGraph?: HubGithubOptions['readGraph']
  readWork?: HubGithubOptions['readWork']
  /** #2584 P2: the hub's SQLite store, the only writer of the mirror's issues and PRs, the agent-reported threads and the `launch` and `automation` ledger records (docketship#5579). The state store keeps the machine state, the mirror's meta and change log, and every other record set. The hub closes it on stop. Absent: the state store holds all of it. */
  hubStore?: HubStore
  closingStories?: (repo: string, pr: number) => string[] // STL-13: the stories a PR closes, for an archived check's `closes`; absent: `hubStore`'s edges (`storiesClosedBy`). A test injects it to count the lookups.
  /**
   * #2584 P4: the rows service and the runners read derived rows from `hubStore` (re-derived only for the subjects a store change names, plus their dependents) instead of calling the full derive. Needs
   * `hubStore`; the hub finishes the first derive before it listens. Default false. With `hubStore` and the flag off, the incremental derive still runs and its full check still compares and logs.
   */
  incrementalDerive?: boolean
  /** docketship#2610 `hub-resource`: the hub samples its own CPU and heap through this probe, captures a profile or snapshot on a breach, and asks `exit` to stop it above 95% heap. Absent: no sampler runs. */
  /** docketship#3986: reads the hub's own heap for `GET /api/hub-resource/heap`. Absent: that route answers 503. */
  heap?: HeapReader
  resource?: Pick<HubResourceOptions, 'probe' | 'random' | 'schedule' | 'exit'> & Partial<Pick<HubResourceOptions, 'periodMs' | 'cpuLimitPct' | 'cpuWindowMs' | 'profileMs' | 'heapRepairRatio' | 'heapExitRatio'>>
  /** docketship#2336: the directory the journal's daily `<day>.jsonl` archive goes to. Absent: the hub keeps no journal. */
  journalDir?: string
  /** Milliseconds between archive passes over the journal's finished days; the first pass runs at start. Default 1 hour. */
  journalArchiveIntervalMs?: number
  /** STL-4: the directory the row log's daily `<day>.jsonl` archive goes to: every transition and attempt entry the hub writes, kept beyond the store's 500-entry cap. The row log is built with or without `allowCommands`. Absent: no archive. */
  rowLogArchiveDir?: string
  /** docketship#405: scores `evals/` once per status review. Absent: the review's report carries no eval scores. */
  nightlyEvals?: NightlyEvals
  /** docketship#408: the sources of the audit scores beyond GitHub (cloud-cost, tool-wait, eval-pass, slop-matches). Absent, or without a store: the nightly review writes none of them. */
  auditSources?: { repos: () => SourcedRepo[]; evalRepos: () => string[]; billing: CloudBilling; transcripts: TranscriptSource; slop: SlopSource }
  /** docketship#2867: how long the start waits for the state store's reads before it opens the port anyway. A step still waiting then finishes after the listener opens. Default 5 seconds. */
  storeWaitMs?: number
}

/** docketship#2867: the longest a start waits on the state store's reads before the hub listens. */
export const DEFAULT_STORE_WAIT_MS = 5_000
/** docketship#2867: how often a hub that listened before its ledger read tries that read (and the repo files) again. */
const STORE_RETRY_MS = 10_000
/** docketship#2867: how long one source read of the incremental derive waits on the state store. This bound holds when a read never settles. */
const STORE_READ_MS = 10_000
export const DEFAULT_BACKFILL_INTERVAL_MS = 15 * 60_000
export const DEFAULT_BACKFILL_CHECK_MS = 60_000
/** docketship#3444: T3 caches its usage probe for 5 minutes (reqts/usage-sources.md, candidate E), so a pass more often than that reads the same snapshot. */
export const DEFAULT_USAGE_PASS_MS = 300_000
/** docketship#3446: how often the hub looks for a pending question past `parkAfterMinutes`. The setting is in minutes, so a minute's lag parks a thread at most a minute late. */
export const DEFAULT_PARK_CHECK_MS = 60_000
/** docketship#370: a quiet day costs one `gh pr list` per pass, so a pass every 15 minutes records a busy day within 15 minutes of its 20th merge. */
export const DEFAULT_CLEAR_DAY_CHECK_MS = 15 * 60_000
/** docketship#5139: how often the carried Merge presses are read; a pass with none makes no GitHub call. */
const DEFAULT_PRESS_PASS_MS = 30_000
export const DEFAULT_BACKFILL_SPACING_MS = 5_000
const DEFAULT_JOURNAL_ARCHIVE_INTERVAL_MS = 60 * 60_000
const DEFAULT_LEDGER_POLL_MS = 300_000
/** #2763: how long a restarted hub that holds stored rows waits for the first rows read before it runs its startup derive. */
const FIRST_PASS_GRACE_MS = 5_000

export interface RunningHub {
  url: string
  host: string
  port: number
  /** docketship#2259: the launch class runner; absent unless commands, the launch settings and an owner lease check are all given. Its `pass()` runs one look at the sources. */
  launchRunner?: { pass(): Promise<{ launched: string[]; drained: string[] }> }
  /** docketship#2256: the message class runner; absent unless commands, an owner lease check, a `gh` and every message input are given. Its `pass()` runs one look at the sources. */
  messageRunner?: { pass(): Promise<MessagePass> }
  /**
   * Disconnects the relay, closes the agent link and the listener, then releases the store.
   * docketship#5214: `onStep` hears the name of each step as it starts, so a caller with a deadline can name the step still running.
   */
  stop(onStep?: (step: string) => void): Promise<void>
}

/** docketship#4018: how long `stop()` lets a `gh` call in flight finish before it kills the child. */
export const STOP_GRACE_MS = 3000

/** `gh` with every call tied to `halt`: aborting kills the child (the whole process group), so a paginated read cannot keep the stopped hub alive. A call that brings its own signal stops on either. */
function haltableGh(gh: Pick<GitHubPort, 'run'>, halt: AbortSignal): Pick<GitHubPort, 'run'> {
  return { run: (args, opts) => gh.run(args, { ...opts, signal: opts?.signal === undefined ? halt : AbortSignal.any([opts.signal, halt]) }) }
}

export async function startHubServer(given: HubServeOptions): Promise<RunningHub> {
  const halt = new AbortController()
  // docketship#2867: a class runner acts only once the hub holds one good read of the shared ledger. A hub that listened before the state store answered has an empty ledger, and a runner that deduped against it would act twice.
  let ledgerLoaded = (): boolean => false
  const givenOwner = given.automationOwner
  const options: HubServeOptions = {
    ...(givenOwner === undefined ? given : { ...given, automationOwner: { holds: async (cls) => ledgerLoaded() && givenOwner.holds(cls) } }),
    ...(given.gh === undefined ? {} : { gh: haltableGh(given.gh, halt.signal) }),
  }
  if (options.incrementalDerive === true && options.hubStore === undefined) throw new Error('The hub reads derived rows from the hub store only when it has one: pass `hubStore` with `incrementalDerive`')
  const store = withKeyPrefix(options.store)
  const journal: Journal | undefined = options.journalDir === undefined ? undefined : createJournal({ store, files: createNodeJournalFiles(options.journalDir), now: () => new Date((options.now ?? Date.now)()), newId: randomUUID })
  // docketship#3294: a hub.sqlite written before the rename holds rows whose facts carry the old owner-wait kind. Rewrite them before anything reads rows, and journal the count.
  const ownerKindRows = options.hubStore === undefined ? 0 : rewriteOwnerKind(options.hubStore)
  if (ownerKindRows > 0) {
    options.log(`hub: rewrote ${ownerKindRows} stored row${ownerKindRows === 1 ? '' : 's'} from the kind ${OLD_OWNER_KIND} to ${NEW_OWNER_KIND}`)
    await journal?.append({ threadId: 'hub', subject: 'rows', kind: 'migrate.owner-kind', source: 'migrate', at: new Date((options.now ?? Date.now)()).toISOString(), durationMs: 0, inputs: { from: OLD_OWNER_KIND, to: NEW_OWNER_KIND }, output: { rows: ownerKindRows }, outcome: 'rewritten' }).catch((error: unknown) => options.log(`hub: the owner-kind journal event failed: ${error instanceof Error ? error.message : String(error)}`))
  }
  // docketship#2337: the writers that fill the journal. They need the agent link and the ledger, which exist after this line, so the link's inbound hook reads the variable when it fires.
  let journalWriters: JournalWriters | undefined
  const health = options.health ?? createHealth(() => new Date((options.now ?? Date.now)()))
  // #2631: the live feed runs a pass when something it reads changed. Each write point below calls `liveBus.wake()`: a store commit, a ledger refresh that moved, an agent report or connection, a health change, the relay's coverage. A changed viewer or epic prefix has no write point; `liveInputs` (#2644) reads both after each ledger refresh.
  const liveBus = createWakeBus()
  health.onChange(() => liveBus.wake())
  // #2072: the agents' reports feed the allowlist and the ledger; the bridge's own keys are read through a view that throws on any write.
  // The mirror exists only after the link (the GitHub reader reads the link's reported repos), so the parked read binds to it later.
  let parkedRead: ParkedReader | undefined
  let launchedRead: ((threadId: string) => boolean | undefined) | undefined
  // docketship#2700: the answer pass needs the link (to reply) and the policy (the owner-only list), so the link's hooks read this variable when they fire.
  let answerPass: AnswerPass | undefined
  let parkWaiting: ParkWaiting | undefined
  // docketship#2958: the typed asks need the link (to reply) and the policy (the owner-only list), so the link's hooks read this variable when they fire.
  let asks: Asks | undefined
  // docketship#2714: `question-on-closed-story` needs the link and the heal runner, so the link's hooks read this variable when they fire.
  let threadQuestionHeal: QuestionOnClosedStory | undefined
  // docketship#3154, #3345, #3448: the hub's one usage salt keys the agents' accounts (`identityKeyOf`) and the OpenRouter key; it lives in the shared store, so a restart keeps it.
  const hubUsageSalt = createHubUsageSalt(store)
  // #2364: the agents' activity samples go to the shared `activity` stream, and #3314, #3448: their account reports to the `usage-readings` record set, through a store scoped to those two names.
  // docketship#5026: a thread is automation's when the merged ledger holds a launch record of it that carries `autostart` (a Start, Fix, review or cleanup the runner sent); every other thread is James's. The set is rebuilt only when the ledger's version moves, and a ledger not read yet reads `owner`.
  let automationThreads: { version: string; ids: ReadonlySet<string> } | undefined
  const startedByOf = (threadId: string): StartedBy => {
    try {
      const version = ledger.version()
      let held = automationThreads
      if (held?.version !== version) {
        const merged = ledger.ledger()
        held = { version, ids: new Set([...merged.launches, ...(merged.foreign ?? [])].filter((l) => l.autostart === true).map((l) => l.threadId)) }
        automationThreads = held
      }
      return held.ids.has(threadId) ? 'automation' : 'owner'
    } catch {
      return 'owner'
    }
  }
  /** Effective baseline launch cap: Settings `settings:model-select.threshold` layered over `config.modelSelect.threshold`, else `DEFAULT_THRESHOLD` (70). */
  const defaultCapNow = async (): Promise<number> => {
    const raw = (await readSharedPrefs(readOnlyView(options.store)))[MODEL_SELECT_KEY]
    const parsed = raw === undefined ? undefined : (() => { try { return ModelSelectSchema.safeParse(JSON.parse(raw)) } catch { return undefined } })()
    const override = parsed?.success === true ? parsed.data : undefined
    return override?.threshold ?? options.settings?.modelSelect?.()?.threshold ?? DEFAULT_THRESHOLD
  }
  const frameSamples = createFrameSamples({
    startedByOf,
    defaultCap: defaultCapNow,
    store: options.store,
    now: () => new Date((options.now ?? Date.now)()),
    writeSamples: options.writeSamples === true,
    log: options.log,
    ...(options.usageAliases === undefined ? {} : { usageAliases: options.usageAliases }),
    // #3460: the provider exists with or without the hub's own key, so a key only an agent's machine holds is an account too.
    openrouter: {
      keys: async () => {
        const budget = await options.openrouterBudget?.()
        return budget?.keyId === undefined ? [] : [{ keyId: budget.keyId, spendUsd: budget.spendUsd, remainingUsd: budget.remainingUsd, resetsAt: budget.resetsAt }]
      },
      salt: () => hubUsageSalt.get(),
    },
  })
  options.bindHubUsage?.(() => frameSamples.latestUsage())
  // #3314, #3448: one pass at boot, so a hub with no usage reading says so in its log once. #3448 drops the Claude accounts stored under an instance id or a cswap key first, so the pass builds the set again.
  if (options.writeSamples === true) {
    frameSamples
      .dropLegacy()
      .then(({ dropped, remaining }) => options.log(`usage: dropped ${dropped} stored Claude account(s) keyed by instance id or cswap key; ${remaining} remain`))
      .then(() => frameSamples.collect())
      .catch((error: unknown) => options.log(`usage: the boot pass failed: ${error instanceof Error ? error.message : String(error)}`))
  }
  // #2584 P3: with a hub store, each thread an agent reports is written to SQLite alone; the state store keeps the machine state. Without one, the state store holds the threads too.
  const storeThreads = options.hubStore === undefined ? createStateThreadStore(store, options.log) : createHubThreadStore(store, options.hubStore, options.log)
  const loopTimers = options.timers ?? realLoopTimers
  const startLoop = createLoopStarter(loopTimers)
  // docketship#3444: a pass on a timer, so a provider's readings (OpenRouter, or an account report that has aged) are stored with no new agent report; a failed pass is logged and the loop goes on.
  const stopUsageLoop = options.writeSamples === true ? startLoop(() => frameSamples.collect().catch((error: unknown) => options.log(`usage: a pass failed: ${error instanceof Error ? error.message : String(error)}`)), options.usagePassMs ?? DEFAULT_USAGE_PASS_MS) : undefined
  // docketship#2867: each step of the start that reads the state store waits at most `storeWaitMs` for it, all steps sharing one wait. A hub whose store did not answer opens its port with what SQLite holds, and the step goes on in the background: a failure is logged, and the ledger retry below reads the shared sets again.
  let markListening: () => void = () => undefined
  const listening = new Promise<void>((resolve) => {
    markListening = resolve
  })
  let storeWaitOver = false
  const storeWait = new Promise<void>((resolve) => {
    const cancel = loopTimers.schedule(() => {
      storeWaitOver = true
      resolve()
    }, options.storeWaitMs ?? DEFAULT_STORE_WAIT_MS)
    void listening.then(cancel)
  })
  /** docketship#2867: a read that must not outlast the state store: it rejects after STORE_READ_MS, so the derive's first pass fails (and retries) and the rows service answers from the stored rows. */
  const readWithin = <T>(label: string, work: T | Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const cancel = loopTimers.schedule(() => reject(new Error(`${label} did not answer in ${STORE_READ_MS / 1000} s`)), STORE_READ_MS)
      Promise.resolve(work).then((value) => { cancel(); resolve(value) }, (error: unknown) => { cancel(); reject(error) })
    })
  const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))
  const duringStart = async <T>(label: string, work: Promise<T>, late: T): Promise<T> => {
    const background = (): T => {
      work.catch((error: unknown) => options.log(`hub: ${label} failed while the store was unreachable: ${errorText(error)}`))
      return late
    }
    if (storeWaitOver) return background()
    const outcome = await Promise.race([
      work.then((value) => ({ kind: 'value' as const, value }), (error: unknown) => ({ kind: 'error' as const, error })),
      storeWait.then(() => ({ kind: 'late' as const })),
    ])
    if (outcome.kind === 'late') {
      options.log(`hub: ${label} is waiting for the state store; the hub listens without it and the step finishes when the store answers`)
      return background()
    }
    if (outcome.kind === 'error') {
      options.log(`hub: ${label} failed, the hub listens without it: ${errorText(outcome.error)}`)
      return late
    }
    return outcome.value
  }
  // docketship#3154: the per-machine agent tokens live in the shared store, so a hub restart keeps them and a revoke holds.
  const link = createAgentLink({ machineTokens: createMachineTokens(store), usageSalt: () => hubUsageSalt.get(), startLoop, onChange: () => liveBus.wake(), store: storeThreads, onThreadChange: async (machineId, held, next) => {
    await threadQuestionHeal?.onThread(held, next)
    await asks?.onThreadChange(machineId, held, next)
    await answerPass?.onThreadChange(machineId, held, next)
    await journalWriters?.inbound(machineId, held, next, { announce: true })
  }, onMachineThreads: async (machineId, threads) => {
    await threadQuestionHeal?.onMachineThreads(threads)
    await asks?.scan(machineId, threads)
    await answerPass?.scan(machineId, threads)
  }, answering: { has: (threadId) => answerPass?.answering.has(threadId) === true, version: () => answerPass?.answering.version() ?? 0 }, parked: { overlay: (thread) => parkWaiting?.overlay(thread) ?? thread, version: () => parkWaiting?.version() ?? 0 }, onSamples: (machineId, samples) => frameSamples.accept(machineId, samples), timeoutMs: options.agentTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS, ...(options.agentLaunchTimeoutMs === undefined ? {} : { launchTimeoutMs: options.agentLaunchTimeoutMs }), commandClock: options.agentClock, log: options.log, newId: randomUUID, ...(options.agentHeartbeat === undefined ? {} : { heartbeat: options.agentHeartbeat }), parkedFor: async (threadId) => parkedRead?.(threadId), launchedFor: async (threadId) => launchedRead?.(threadId) })
  // The reports an earlier hub process saved load before the ledger reads them, so the runners never dedupe on an empty picture of a machine.
  await duringStart('the agents\' saved reports', link.ready(), undefined)
  const repos = (): string[] => unionRepos(options.repos(), link.reported().map((machine) => machine.registry))
  // #2584 P3: with a hub store, the `launch` and `automation` records the hub writes live in SQLite alone. `ledgerStore` is the store those writers share; every other set passes through untouched.
  const ledgerStore = options.hubStore === undefined ? options.store : createHubLedgerStore(options.store, options.hubStore, options.log)
  // docketship#2610: the repair for a stuck effect claim; set once the heal runner exists (below), read at call time.
  let onClaimHeld: ((claim: ClaimInspection) => Promise<boolean>) | undefined
  // docketship#4095: the scorecard's day rows live in the hub store, so a hub with none keeps none.
  const scorecard = options.hubStore === undefined ? undefined : createScorecard({ store: options.hubStore, github: options.gh === undefined ? null : scorecardGitHub(options.gh), now: () => new Date((options.now ?? Date.now)()), warn: options.log })
  // The first read resumes from the saved cursors; each later ledger or PR commit asks for the next.
  const offScorecard = scorecard === undefined ? undefined : options.hubStore?.onCommit((commit) => { if (commit.kinds.includes('ledger') || commit.kinds.includes('prs')) void scorecard.wake() })
  void scorecard?.wake()
  const onTransition = scorecard === undefined ? {} : { onTransition: scorecard.rowTransition, onObserved: scorecard.rowsObserved }
  // docketship#4095: `POST /api/scorecard:backfill` with a window. A second scorecard counts what this run wrote; `scorecard_seen` makes it add nothing the live one or an earlier run counted.
  const scorecardDayRows: ScorecardDeps['dayRows'] | undefined = options.hubStore === undefined ? undefined : async ({ sinceDays, until }) => {
    const hubStore = options.hubStore
    if (hubStore === undefined) return { dayRows: 0, failed: [] }
    const end = until ?? new Date((options.now ?? Date.now)())
    const start = new Date(end.getTime() - sinceDays * 86_400_000)
    const written = new Set<string>()
    const run = createScorecard({ store: hubStore, github: options.gh === undefined ? null : scorecardGitHub(options.gh), now: () => new Date((options.now ?? Date.now)()), warn: options.log, onWrote: (delta) => written.add(`${delta.repo} ${delta.day} ${delta.metric}`) })
    const history = (): Promise<readonly ArchivedEntry[]> => (options.rowLogArchiveDir === undefined ? Promise.resolve([]) : readRowLogArchive(options.rowLogArchiveDir, { since: start.toISOString() }, options.log))
    const failed = await run.backfill({ repos: repos(), since: start, until: end, history })
    // The live scorecard holds the open waits in memory; the run just wrote some.
    scorecard?.refresh()
    return { dayRows: written.size, failed }
  }
  const writes = options.allowCommands === true ? createRowWrites({ ...onTransition, store: ledgerStore, now: () => new Date((options.now ?? Date.now)()), warn: options.log, host: hostname(), rowLogArchiveDir: options.rowLogArchiveDir, onHeld: async (claim) => (await onClaimHeld?.(claim)) ?? false }) : undefined
  // STL-12: the row log and its archive exist on every hub; only the press handlers (`writes`) need `--allow-commands`.
  const rowLogWrites = writes ?? createRowLogWrites({ ...onTransition, store: ledgerStore, now: () => new Date((options.now ?? Date.now)()), warn: options.log, host: hostname(), rowLogArchiveDir: options.rowLogArchiveDir })
  // docketship#2229: a record of the shared `adopted` set whose thread no agent has reported for 14 days is deleted on the ledger refresh; `threads/{id}:delete` deletes it at once.
  const pruner = writes === undefined ? undefined : createAdoptedPruner({ store, held: async () => new Set((await link.list()).map((thread) => thread.threadId)), remove: (threadId) => writes.unadopt(threadId), now: options.now ?? Date.now })
  // docketship#5381: the hub's own GitHub writes (the merge lane's story close, the epic-id sync, the status comment) run on the broker's installation token for the repo they name, so they post as the App.
  // A call that names no repo, and a repo the App does not cover, stay on `gh`.
  const appWriter = (gh: Pick<GitHubPort, 'run'>): Pick<GitHubPort, 'run'> => {
    const broker = options.broker
    return broker === undefined ? gh : tokenWriteGh(gh, (repo) => broker.tokenFor(repo), options.baseEnv ?? {})
  }
  // #2230: with commands on and a `gh`, the GitHub write verbs run on the machine's login, and the reviewed marks are the shared `reviewed` set (the bridges read it too).
  const githubWrites: HubOptions['githubWrites'] = options.allowCommands === true && options.gh !== undefined ? { gh: options.gh, writeGh: appWriter(options.gh), reviewed: createSharedReviewed({ store: writableSets(options.store, ['reviewed'], ['ledger:changes']), now: () => new Date((options.now ?? Date.now)()), warn: options.log }), flagged: createFlaggedCards(writableSets(options.store, [FLAGGED_SET])) } : undefined
  // docketship#5139: the Merge presses waiting on a branch update, shared by the merge verbs and the pass below.
  if (githubWrites !== undefined) githubWrites.presses = { store: createPressStore(writableSets(options.store, [PRESS_SET]), options.log), now: () => new Date((options.now ?? Date.now)()) }
  await duringStart('the shared reviewed set', githubWrites?.reviewed.load() ?? Promise.resolve(), undefined)
  const reviewed = githubWrites?.reviewed
  let wokenLedgerVersion: string | undefined
  // #2644: the viewer and the epic prefixes have no write point; the check runs after each ledger read (a tick the hub already has) and wakes the feed when either moved. Built once `rows` exists.
  let liveInputs: LiveInputsWatch | undefined
  const ledger = createHubLedger({ timers: loopTimers, shared: readOnlyView(options.store), ...(options.hubStore === undefined ? {} : { stored: options.hubStore }), reported: () => link.reported(), reportedVersion: () => link.reportedVersion(), warn: options.log, afterRead: async (shared) => {
      // #2230: the shared `reviewed` set is read on the same pass, so a bridge's mark-reviewed reaches the rows within one refresh.
      await reviewed?.load().catch((error: unknown) => options.log(`hub: the shared reviewed set was not read: ${error instanceof Error ? error.message : String(error)}`))
      await pruner?.prune(Object.keys(shared.adopted))
      await liveInputs?.check()
      // #2631: a read that moved the ledger wakes the live feed; a read that found nothing new does not.
      const version = ledger.version()
      if (version !== wokenLedgerVersion) {
        wokenLedgerVersion = version
        liveBus.wake()
      }
    } })
  ledgerLoaded = () => ledger.loaded()
  const restoreThreadLaunches = async (): Promise<void> => {
    if (!ledger.loaded()) return
    const { restored, dropped } = await syncThreadLaunches({
      store: writableSets(options.store, [THREAD_LAUNCH_SET]),
      threads: (await link.list()).map(threadFactsOf),
      launches: allLaunches(ledger.ledger()),
      rowLog: (subject) => readSharedRowLog(readOnlyView(options.store), subject, options.log, ['action']),
      now: () => new Date((options.now ?? Date.now)()),
      warn: options.log,
    })
    if (restored + dropped === 0) return
    options.log(`hub: per-thread launch records: ${restored} restored from the row log, ${dropped} dropped`)
    await ledger.settle()
  }
  await duringStart('the first read of the shared ledger', ledger.refresh(), undefined)
  // docketship#316: restores the launch records of open threads that a later launch of the same subject replaced. It runs beside the start; until it ends the settle rules hold those threads.
  if (options.allowCommands === true) void restoreThreadLaunches().catch((error: unknown) => options.log(`hub: the per-thread launch records were not read: ${errorText(error)}`))
  // docketship#2337: every automation record the hub writes goes through the journaling writer, so each rule's decision leaves one `rule.<rule>` event. Build a writer here, never with `createAutomationWriter` directly.
  const automationWriter = (): AutomationWriter => journaledAutomation(createAutomationWriter(writableAutomationStore(ledgerStore)))
  // docketship#3915 change 8: each record also becomes an `automation` attempt in the subject's row log.
  const subjectOfThread = (threadId: string): string | undefined => ledger.ledger().adopted[threadId] ?? launchesOf().find((l) => l.threadId === threadId)?.subjectKey ?? subjectOfThreadId(threadId) ?? undefined
  const journaledAutomation = (writer: AutomationWriter): AutomationWriter => rowLoggedAutomation(journalWriters?.automation(writer) ?? writer, { writes: rowLogWrites, subjectOf: subjectOfThread })
  // docketship#2337: the subject of a thread, the thread of a subject and the rule behind a sent message, read from the merged ledger.
  const launchesOf = (): ReturnType<typeof ledger.ledger>['launches'] => {
    const merged = ledger.ledger()
    return [...merged.launches, ...(merged.foreign ?? [])]
  }
  journalWriters = journal === undefined ? undefined : createJournalWriters({
    journal,
    now: () => new Date((options.now ?? Date.now)()),
    warn: options.log,
    subjectOf: subjectOfThread,
    threadOfSubject: (subject) => launchesOf().filter((l) => l.subjectKey === subject && l.kind !== 'adopted').sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0)).at(0)?.threadId,
    ruleOfMessage: (threadId, messageId) => ledger.ledger().automation.find((r) => r.threadId === threadId && r.messageId === messageId)?.rule,
    // docketship#67: the PR time the Fix hold compares (`pr.createdAt` is the mirror record's `updatedAt`), so the measured open-to-link gap is the one the hold waits out.
    prOpenedAt: (repo, number) => github.snapshotRead.pr?.(repo, number)?.updatedAt,
    inputsOf: async (threadId) => {
      const held = await link.get(threadId)
      return ruleInputsOf({ threads: held === undefined ? [] : [threadFactsOf(held)], ledger: ledger.ledger() }, threadId)
    },
  })
  // docketship launched a thread when the merged ledger holds a launch record for it that is not `adopted`; a read that throws reads as unknown.
  launchedRead = (threadId) => {
    try {
      const merged = ledger.ledger()
      return launchedThreadIds(merged).has(threadId)
    } catch {
      return undefined
    }
  }
  // docketship#2610: `issue-stale` runs on a merged pull_request delivery. The check is built below, once the ledger, the heal runner and the readers exist.
  let onMerged: ((pr: MergedPr) => Promise<void>) | undefined
  // reqts/queue-merge-landing.md: the post-merge steps of a PR the merge queue merged run on the same delivery; built below with the github class's inputs.
  let onMergedLanding: ((pr: MergedPr) => Promise<void>) | undefined
  // docketship#2610: `closed-with-open-pr` runs on a webhook `issues closed` delivery and on the hub's own story close; the check is built below with the heal runner.
  let onIssueClosed: ((story: ClosedStory) => Promise<void>) | undefined
  // reqts/self-healing.md `promotion-cap`: a webhook `pull_request opened` delivery for a Pipecraft promotion PR closes the repo's promotion PRs beyond the newest three; built below with the claims.
  let onPrOpened: ((pr: OpenedPr) => Promise<void>) | undefined
  // A webhook `issue_comment created` delivery on an open PR, from a person, goes to the PR's thread or starts a Thread on this; built below, once `callRow` exists.
  let onPrComment: ((comment: PrComment) => Promise<void>) | undefined
  // docketship#306 (reqts/approvals-reviewer-reply.md): a webhook reply from a reviewer an `approvals:` gate names moves the PR's labels and wakes the story; built below, once `callRow` exists.
  let onReviewerReply: ((reply: ReviewerReply) => Promise<void>) | undefined
  // docketship#140: a webhook `issues`, `pull_request`, `issue_comment`, `pull_request_review_comment` or `pull_request_review` delivery on the own repo has its private terms masked; built below with the App-token writer.
  let onDeliveredText: ((delivery: DeliveredText) => Promise<void>) | undefined
  // docketship#154: the issues a backfill read wrote to the mirror have their bodies and comments masked the same way; built below with the same writer.
  let onIssuesRead: ((read: ReadIssues) => Promise<void>) | undefined
  // reqts/self-healing.md `ci-startup-failure`: a webhook `check_suite completed` delivery reruns a failed run that started no jobs; built below with the heal runner.
  let onCheckSuiteCompleted: ((suite: FinishedCheckSuite) => Promise<void>) | undefined
  // docketship#4084: a finished check on a commit wakes the github class's merge batch when the commit is a candidate under test; built below with that class.
  let onCommitChecked: ((commit: { repo: string; sha: string }) => void) | undefined
  // docketship#2953: a mirror change logs an epic's story count when its `phase:*` label changed; built below, once the rows readers exist.
  let onEpicPhaseSync: (() => Promise<void>) | undefined
  // docketship#4513: the backfill keeps a closed story past its 30-day window while its merge sha waits on a deploy; built below, once the automation records are readable.
  let keepClosedIssue: ((issue: MirrorIssue, repo: string) => boolean) | undefined
  // docketship#4090: a repo file read gives the recurring service the repo's entries; built below with the effect claims.
  let onRepoFile: ((repo: string, policy: PolicyValues | null) => void) | undefined
  let journeysOf: ((repo: string) => RepoPolicy['journeys']) | undefined
  const github = createHubGithub({
    store,
    journeys: (repo) => journeysOf?.(repo),
    keepClosed: (issue, repo) => keepClosedIssue?.(issue, repo) === true,
    onRepoFile: (repo, policy) => onRepoFile?.(repo, policy),
    onCheckSuiteCompleted: (suite) => onCheckSuiteCompleted?.(suite),
    onCommitChecked: (commit) => onCommitChecked?.(commit),
    onMirrorChange: () => {
      liveBus.wake()
      void onEpicPhaseSync?.()
    },
    health,
    repos,
    onMerged: async (pr) => void (await Promise.all([onMerged?.(pr), onMergedLanding?.(pr)])),
    onIssueClosed: (story) => onIssueClosed?.(story),
    // docketship#4403: a merged or closed PR clears its PR threads' open questions (`question-on-closed-pr`).
    // docketship#4075: a lesson's rule PR that closed moves its lesson (merged: `promoted`; unmerged: `active`).
    onPrClosed: (pr) => {
      options.hubStore?.lessons.prClosed(pr.repo, pr.number, pr.merged, pr.head)
      // docketship#4095: the scorecard counts the PR's merge day and its green turns.
      return Promise.all([scorecard?.prClosed(pr), threadQuestionHeal?.onPrClosed(pr)]).then(() => undefined)
    },
    onPrOpened: (pr) => onPrOpened?.(pr),
    onPrComment: (comment) => onPrComment?.(comment),
    onReviewerReply: (reply) => onReviewerReply?.(reply),
    onDeliveredText: (delivery) => onDeliveredText?.(delivery),
    onIssuesRead: (read) => onIssuesRead?.(read),
    // A repo switched off in Settings leaves no banner and marks nothing down.
    disabledRepos: () => (options.rows?.disabledRepos ?? ledger.disabledRepos)(),
    log: options.log,
    ...(options.broker === undefined ? {} : { broker: options.broker }),
    ...(options.gh === undefined || options.githubReads === false ? {} : { gh: options.gh }),
    ...(options.baseEnv === undefined ? {} : { baseEnv: options.baseEnv }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.readGraph === undefined ? {} : { readGraph: options.readGraph }),
    ...(options.readWork === undefined ? {} : { readWork: options.readWork }),
    ...(options.hubStore === undefined ? {} : { hubStore: options.hubStore }),
  })
  // docketship#2610 (reqts/self-healing.md): the hub's one repair path (24 h cap, `heal:<invariant>` record, a story when an invariant keeps breaking) and the guards that use it.
  // `record-not-final` wraps the writer the settle and message runners share; `issue-stale` needs the command verbs on, because it writes a record.
  const heal = createHubHeal({
    automation: automationWriter(),
    records: () => ledger.ledger().automation,
    afterWrite: () => ledger.settle(),
    ...(options.gh === undefined ? {} : { gh: options.gh }),
    now: () => new Date((options.now ?? Date.now)()),
    newId: randomUUID,
    warn: options.log,
  })
  if (options.allowCommands === true && options.gh !== undefined && options.automationOwner !== undefined) {
    const ciStartup = createCiStartupFailure({ heal, gh: options.gh, holds: () => options.automationOwner?.holds('github') ?? Promise.resolve(false), warn: options.log })
    onCheckSuiteCompleted = (suite) => ciStartup.onCheckSuiteCompleted(suite)
  }
  const finalGuard = guardRecordFinal({ writer: automationWriter(), heal })
  const closedWithOpenPr =
    options.allowCommands === true && options.gh !== undefined && options.automationOwner !== undefined
      ? createClosedWithOpenPr({
          heal,
          github: async () => (await readGithubSnapshot(github, rows, new Date((options.now ?? Date.now)()))).github,
          gh: options.gh,
          holds: () => options.automationOwner?.holds('github') ?? Promise.resolve(false),
          warn: options.log,
        })
      : undefined
  // docketship#4885: GitHub closes an epic from a merged PR's closing keyword with no verify run; the check reopens it. It reads the issue live, so a story or an open epic changes nothing.
  const epicClosedUnverified =
    options.allowCommands === true && options.gh !== undefined && options.automationOwner !== undefined
      ? createEpicClosedUnverified({ heal, gh: options.gh, holds: () => options.automationOwner?.holds('github') ?? Promise.resolve(false), warn: options.log })
      : undefined
  // docketship#172: a self-heal story that closed with a merged PR gets a comment when its invariant repairs again within 7 days of the merge, or when the 7 days pass with no repair. The ledger is loaded by now, so `start` re-arms the deadlines a restart dropped.
  const closedStoryFollowUp =
    options.allowCommands === true && options.gh !== undefined && options.automationOwner !== undefined
      ? createClosedStoryFollowUp({
          heal,
          gh: options.gh,
          deadlines: createRowDeadlines({
            now: () => (options.now ?? Date.now)(),
            schedule: (fire, delayMs) => {
              const timer = setTimeout(fire, Math.min(delayMs, 2 ** 31 - 1))
              timer.unref()
              return () => clearTimeout(timer)
            },
          }),
          now: () => new Date((options.now ?? Date.now)()),
          holds: () => options.automationOwner?.holds('github') ?? Promise.resolve(false),
          warn: options.log,
        })
      : undefined
  closedStoryFollowUp?.start()
  /** The story a thread is bound to, or undefined for a thread of no story. */
  const storyOfThread = (threadId: string): ClosedStory | undefined => {
    const match = /^story:([^#]+)#(\d+)$/.exec(subjectOfThread(threadId) ?? '')
    return match?.[1] === undefined || match[2] === undefined ? undefined : { repo: match[1], number: Number(match[2]) }
  }
  /** docketship#4403: the PR a PR thread is launched on, or undefined for any other thread. */
  const prOfThread = (threadId: string): { repo: string; number: number } | undefined => {
    const subject = askSubjectOf(subjectOfThread(threadId))
    return subject?.kind === 'pr' ? subject : undefined
  }
  const stillAsking = (t: { openUserInput?: unknown; settledAt: unknown; archivedAt: unknown; deletedAt: unknown }): boolean => t.openUserInput !== null && t.settledAt === null && t.archivedAt === null && t.deletedAt === null
  const threadsOfStory = async (story: ClosedStory) => bind((await link.list()).map(threadFactsOf), ledger.ledger()).get(`story:${story.repo}#${story.number}`) ?? []
  // docketship#2685: the second reader of a story close. A thread that asked the owner something about a story that has since closed has its question dismissed and is settled (`question-on-closed-story`).
  const questionOnClosed =
    options.allowCommands === true && options.gh !== undefined && options.automationOwner !== undefined
      ? createQuestionOnClosedStory({
          heal,
          gh: options.gh,
          threads: link,
          storyOf: storyOfThread,
          asking: async (story) => (await threadsOfStory(story)).filter(stillAsking),
          prOf: prOfThread,
          // A thread's own subject, not `bind`: a story thread that links the PR keeps its question until its story closes.
          askingPr: async (pr) => (await link.list()).map(threadFactsOf).filter((t) => stillAsking(t) && subjectOfThread(t.threadId) === prKeyOf(pr.repo, pr.number)),
          holds: () => options.automationOwner?.holds('settle') ?? Promise.resolve(false),
          serves: async (threadId, kind) => {
            const held = await link.get(threadId)
            return held !== undefined && link.serves(held.machineId, kind)
          },
          warn: options.log,
        })
      : undefined
  threadQuestionHeal = questionOnClosed
  // docketship#4079 (reqts/lessons.md § Closed-story compaction): the closed story's decision logs fold into `## Outcome`. On a hub that runs a curator it waits for the story's threads' runs.
  const outcomeFold =
    options.allowCommands === true && options.gh !== undefined && options.automationOwner !== undefined
      ? createOutcomeFold({
          gh: options.gh,
          holds: () => options.automationOwner?.holds('github') ?? Promise.resolve(false),
          ...(options.curator === undefined || options.hubStore === undefined ? {} : { curator: options.hubStore.curator }),
          storyOf: storyOfThread,
          bound: async (story) => (await threadsOfStory(story)).map((t) => ({ threadId: t.threadId, live: t.settledAt === null && t.archivedAt === null && t.deletedAt === null })),
          warn: options.log,
        })
      : undefined
  // In order: `closed-with-open-pr` and `epic-closed-unverified` may reopen the issue, and the two readers after them read the story live.
  const onStoryClosedHooks = async (story: ClosedStory): Promise<void> => {
    await closedWithOpenPr?.onStoryClosed(story)
    await epicClosedUnverified?.onStoryClosed(story)
    await questionOnClosed?.onStoryClosed(story)
    await outcomeFold?.onStoryClosed(story)
    await closedStoryFollowUp?.onStoryClosed(story)
  }
  if (closedWithOpenPr !== undefined || epicClosedUnverified !== undefined || questionOnClosed !== undefined || outcomeFold !== undefined || closedStoryFollowUp !== undefined) onIssueClosed = onStoryClosedHooks
  // docketship#2610: the same invariant's second event, a webhook `pull_request opened` delivery; it runs beside the promotion cap below.
  const prOpenedHooks: Array<(pr: OpenedPr) => Promise<void>> = []
  if (closedWithOpenPr !== undefined) prOpenedHooks.push((pr) => closedWithOpenPr.onPrOpened(pr))
  onClaimHeld = claimStuckHook(heal)
  if (options.allowCommands === true && options.gh !== undefined && options.automationOwner !== undefined) {
    const promotionCap = createPromotionCap({
      gh: options.gh,
      holds: () => options.automationOwner?.holds('github') ?? Promise.resolve(false),
      claims: writes === undefined ? null : writes.effects,
      warn: options.log,
    })
    prOpenedHooks.push((pr) => promotionCap.onOpened(pr))
  }
  if (options.allowCommands === true && options.gh !== undefined && options.automationOwner !== undefined && options.outboundGuard !== undefined) {
    const publicRedact = createPublicRedact({
      gh: appWriter(options.gh),
      holds: () => options.automationOwner?.holds('github') ?? Promise.resolve(false),
      guard: options.outboundGuard,
      warn: options.log,
    })
    onDeliveredText = (delivery) => publicRedact.onDelivery(delivery)
    onIssuesRead = (read) => publicRedact.onRead(read)
  }
  // Each hook runs on its own: one that fails does not skip the other.
  if (prOpenedHooks.length > 0) onPrOpened = async (pr) => void (await Promise.allSettled(prOpenedHooks.map((hook) => hook(pr))))
  const prFilesGh = github.readGh ?? options.gh
  if (options.allowCommands === true && prFilesGh !== undefined) {
    const stale = createIssueStale({
      heal,
      issues: (repo) => github.snapshotRead.issues(repo),
      files: async (repo, number) => (await prFilesGh.run(['api', '--paginate', `repos/${repo}/pulls/${number}/files`, '--jq', '.[].filename'], { repo })).stdout.split('\n').filter((line) => line !== ''),
      warn: options.log,
    })
    onMerged = (pr) => stale.onMerged(pr)
  }
  // docketship#4074 (reqts/lessons.md § Counters): a merged story PR credits `helped` to the lessons its story's brief carried. It needs the lessons table (the hub store) and a `gh` to read the PR's reviews and checks.
  if (options.allowCommands === true && prFilesGh !== undefined && options.hubStore !== undefined) {
    const credit = createLessonCredit({ lessons: options.hubStore.lessons, facts: ghMergedPrFacts(prFilesGh), now: options.now ?? Date.now, ...(options.log === undefined ? {} : { warn: options.log }) })
    const stale = onMerged
    onMerged = async (pr) => void (await Promise.all([stale?.(pr), credit.onMerged(pr)]))
  }
  parkedRead = createParkedReader(github.mirror)
  await duringStart('the stored repo policy files', github.loadRepoFiles(), undefined)
  // docketship#2229: with commands on, the ledger and queue verbs write the bridges' shared sets through the bridges' own writers, over a store scoped to those sets.
  await duringStart('the load of the row-write records', rowLogWrites.start(), undefined)
  const rows: NonNullable<HubOptions['rows']> = {
    // docketship#5438: the launch runner's limits (`slots` in automation-launch-rules.ts), read for the Fix notes so a red PR row a pause, a load hold, a usage hold, a spent hourly rate or a full thread cap keeps from starting names that limit.
    ...(options.launch === undefined ? {} : {
      fixSlots: (at: Date) => {
        if (launch === undefined) return null
        const limits = launchLimitsOf(storedLimits(launch.defaultMachine, launch.config.maxThreads), launch.defaultMachine, launch.config.maxThreads)
        const hold = limits.autostartPausedAt !== null ? 'Starts wait: autostart is paused' : (limits.loadHold ?? limits.usageHold ?? null)
        return { maxThreads: autostartThreadCap(limits, 0), slotBudget: autostartBudgetNow({ limits, launches: ledger.autostartLaunches(), machine: launch.defaultMachine, at }), hold }
      },
      // docketship#145: `fixSlots` reads the ledger's prefs and launches, each connected machine's load report, the usage samples, the pending starts and the clock (the hour's window and the report ages).
      // The stamp calls it again when one of those moved, or the clock crossed a `FIX_SLOTS_WINDOW_MS` boundary, instead of on every read.
      fixSlotsVersion: () => [
        ledger.version(), link.version(), [...link.connected()].sort().map((machine) => `${machine}=${pendingStarts.count(machine)}`).join(','),
        [...frameSamples.resources()].map(([id, held]) => `${id}@${held.receivedAt}`).join(','), usageIdOf(frameSamples.latestUsage()), Math.floor((options.now ?? Date.now)() / FIX_SLOTS_WINDOW_MS),
      ].join('|'),
    }),
    ...options.rows,
    ...(writes === undefined ? {} : { writes, settle: () => ledger.settle() }),
    rowLog: rowLogWrites,
    ...(options.rows?.viewer === undefined && options.viewer !== undefined ? { viewer: options.viewer } : {}),
    ...(journalWriters === undefined ? {} : { journal: journalWriters.verb }),
    // #3710: the incremental derive reads PRs through this `rows`, so a head the shared `reviewed` set marks reaches its snapshot. An explicit `options.rows.reviewedSha` wins.
    ...(options.rows?.reviewedSha !== undefined || reviewed === undefined ? {} : { reviewedSha: (key: string): string | null => reviewed.get(key) ?? null }),
    ledger: options.rows?.ledger ?? ledger.ledger,
    ledgerVersion: options.rows?.ledgerVersion ?? (() => `${ledger.version()}.${reviewed?.version() ?? 0}`),
    // #2082: the bridge's shared start queue, read through the same read-only view as the ledger.
    startQueue: options.rows?.startQueue ?? ledger.startQueue,
    // #2109: other people's thread records, read through the same view; `ledger.version` moves when they change.
    threadRecordsFor: options.rows?.threadRecordsFor ?? ledger.threadRecordsFor,
    // #2100: repos Settings turned off; their rows are not derived. The pref's changes move `ledger.version`.
    disabledRepos: options.rows?.disabledRepos ?? ledger.disabledRepos,
    // docketship#2161: the shared `autostart:repos` allowlist gates which red PRs the fix notes treat as Fix candidates; its changes move `ledger.version`.
    autostartRepos: options.rows?.autostartRepos ?? ledger.autostartRepos,
    ...(options.policyFor === undefined ? {} : (() => { const policy = options.policyFor(github.repoFile); return { policy, ...(options.rows?.policyVersion !== undefined || policy.version === undefined ? {} : { policyVersion: policy.version }) } })()),
    // docketship#4067: the hub checks GitHub for each needs-you card's issue or PR, and for a workflow change on the base branch of each red PR.
    ...(options.rows?.workflowChange === undefined && (github.readGh ?? options.gh) !== undefined ? { workflowChange: (repo: string, baseRef: string, since: string) => readWorkflowChange((github.readGh ?? options.gh)!, repo, baseRef, since) } : options.rows?.workflowChange === undefined ? {} : { workflowChange: options.rows.workflowChange }),
    ...(options.rows?.cardState === undefined && (github.readGh ?? options.gh) !== undefined ? { cardState: (repo: string, kind: 'story' | 'epic' | 'pr', number: number) => readSubjectState((github.readGh ?? options.gh)!, kind, repo, number) } : options.rows?.cardState === undefined ? {} : { cardState: options.rows.cardState }),
  }
  // reqts/approvals-policy.md: the feature map read inherits `journeys` from the resolved policy (workspace default config, `projects.json`); bound here, once `rows.policy` exists.
  journeysOf = (repo) => rows.policy?.().repos[repo.toLowerCase()]?.journeys
  // docketship#3834: the recommended-option rule needs only the command verbs; the model path (`answerPass.answerer` and a `gh`) is the fallback for a question with no marked option.
  if (options.allowCommands === true) {
    const answerDefects = automationWriter()
    answerPass = createAnswerPass({
      answerer: options.answerPass?.answerer,
      gh: options.gh,
      defect: (id, record) => answerDefects.record(id, { threadId: record.threadId, rule: 'brief-defect', key: record.askedAt, value: `${record.outcome}: ${record.question.replace(/\s+/g, ' ').trim().slice(0, 300)}`, at: new Date((options.now ?? Date.now)()).toISOString() }),
      ownerOnly: (repo) => rows.policy?.().repos[repo.toLowerCase()]?.answerOwnerOnly,
      policy: (repo) => rows.policy?.().repos[repo.toLowerCase()],
      ruleVersion: (repo) => ruleVersionOf(rows.policy?.().repos[repo.toLowerCase()]?.answerOwnerOnly),
      threads: () => link.list(),
      held: (threadId) => link.get(threadId),
      reply: (threadId, text) => link.command(threadId, 'message', text),
      onChange: () => liveBus.wake(),
      log: options.log,
      now: () => new Date((options.now ?? Date.now)()),
    })
  }
  // docketship#3027: with no injected source the hub reads each watched repo's develop through its `gh` (the App token when one covers the repo) and takes the repo's open bugs from the mirror; with no `gh` there is no Release card.
  const releaseGh = github.readGh ?? options.gh
  const releaseSources: ReleaseSources | undefined =
    options.release ??
    (releaseGh === undefined
      ? undefined
      : createReleaseSources({
          gh: releaseGh,
          repos,
          promotionBranchOf: (repo) => rows.policy?.().repos[repo.toLowerCase()]?.promotionBranch,
          bugs: async (repo) =>
            (await readGithubSnapshot(github, rows, new Date((options.now ?? Date.now)()))).github.issues
              .filter((issue) => issue.repo.toLowerCase() === repo.toLowerCase() && issue.state === 'open' && isBug(issue.labels))
              .map((issue) => ({ tier: tierOf(issue.labels), createdAt: issue.createdAt })),
          now: () => new Date((options.now ?? Date.now)()),
          windowMs: options.backfillIntervalMs ?? DEFAULT_BACKFILL_INTERVAL_MS,
          warn: options.log ?? (() => undefined),
        }))
  const releases = createReleases({ sources: releaseSources, now: () => new Date((options.now ?? Date.now)()), log: options.log ?? (() => undefined) })
  if (options.allowCommands === true) {
    asks = createAsks({
      releases,
      threads: () => link.list(),
      // docketship#3446: the held copy of a parked thread shows its stored question, so its card still answers.
      held: async (threadId) => { const held = await link.get(threadId); return held === undefined ? undefined : (parkWaiting?.overlay(held) ?? held) },
      isParked: (thread) => parkWaiting?.isParked(thread) === true,
      ownerOnly: (repo) => rows.policy?.().repos[repo.toLowerCase()]?.answerOwnerOnly,
      leftToJames: (threadId, askedAt) => answerPass?.left.has(threadId, askedAt) === true,
      brokeBrief: (threadId, askedAt) => answerPass?.brokeBrief.has(threadId, askedAt) === true,
      backfill: async () => (await answerPass?.backfill()) ?? { answered: 0, remaining: 0 },
      subjectOf: (threadId) => ledger.ledger().adopted[threadId] ?? launchesOf().find((l) => l.threadId === threadId)?.subjectKey ?? subjectOfThreadId(threadId) ?? undefined,
      // The `answer` verb, not `message`: the link's hook runs before it applies the report, so the held copy may not show the question yet, and a `message` would queue behind the open request.
      reply: (threadId, text) => link.command(threadId, 'answer', text),
      message: (threadId, text) => link.command(threadId, 'message', text),
      journal,
      now: () => new Date((options.now ?? Date.now)()),
      onChange: () => liveBus.wake(),
      log: options.log,
    })
  }
  // docketship#2124: the repos the relay covers now, replaced on each `connected` and emptied when it disconnects; `system/health` reads each project's tier from it.
  let relayCovered = new Set<string>()
  // docketship#5123: its connection, last delivery and close reason, recorded by the same sink.
  const relayHealth = createRelayHealth({ configured: options.source !== undefined, sessionPath: options.relaySessionPath ?? null, now: () => (options.now ?? Date.now)() })
  const relay = { configured: options.source !== undefined, covers: (repo: string): boolean => relayCovered.has(repo.toLowerCase()), status: relayHealth.status }
  // docketship#2288: one cap for the launch verbs and the launch runner, the stored limits' thread cap (`limitNow` in automation-launch.ts reads the same prefs).
  // docketship#2500: the 1-minute load a machine's agent last reported with its resources, as the load gate reads it; null (no hold) when it reported none or its last report is older than `LOAD_REPORT_MAX_AGE_MS`.
  const machineLoad = (machine: string): LoadReading | null => {
    const held = [...frameSamples.resources()].find(([id]) => id.toLowerCase() === machine.toLowerCase())?.[1]
    if (held === undefined || held.reading.loadOne === undefined || (options.now ?? Date.now)() - held.receivedAt > LOAD_REPORT_MAX_AGE_MS) return null
    return { one: held.reading.loadOne, cores: held.reading.cpuCount }
  }
  // docketship#2877: the free memory the same report carried, under the same age limit; null when the machine reported none.
  const machineFreeMemory = (machine: string): number | null => {
    const held = [...frameSamples.resources()].find(([id]) => id.toLowerCase() === machine.toLowerCase())?.[1]
    return held === undefined || (options.now ?? Date.now)() - held.receivedAt > LOAD_REPORT_MAX_AGE_MS ? null : held.reading.availableMemoryBytes
  }
  // The age of the machine's last resources sample, stale or not, for the fallback log line (`machineReadings`); null when none arrived since this hub started.
  const machineSampleAgeS = (machine: string): number | null => {
    const held = [...frameSamples.resources()].find(([id]) => id.toLowerCase() === machine.toLowerCase())?.[1]
    return held === undefined ? null : Math.max(0, Math.round(((options.now ?? Date.now)() - held.receivedAt) / 1000))
  }
  // docketship#3005: the CPU busy share the same report carried, under the same age limit; null when the agent sent none (an older agent), and the machine is then admitted on load per core.
  const machineCpuBusy = (machine: string): number | null => {
    const held = [...frameSamples.resources()].find(([id]) => id.toLowerCase() === machine.toLowerCase())?.[1]
    return held === undefined || (options.now ?? Date.now)() - held.receivedAt > LOAD_REPORT_MAX_AGE_MS ? null : held.reading.cpuBusy ?? null
  }
  // docketship#3020: the macOS memory pressure the same report carried, under the same age limit; null when the agent sent none, and the machine is then gated on its free bytes.
  const machineMemoryPressure = (machine: string): MemoryPressure | null => {
    const held = [...frameSamples.resources()].find(([id]) => id.toLowerCase() === machine.toLowerCase())?.[1]
    return held === undefined || (options.now ?? Date.now)() - held.receivedAt > LOAD_REPORT_MAX_AGE_MS ? null : held.reading.memoryPressure ?? null
  }
  // docketship#2877: launches sent in the last 3 minutes count as load on their machine until its own load average shows them.
  const pendingStarts = createPendingStarts(() => (options.now ?? Date.now)())
  const storedLimits = (machine: string, maxThreads: number | undefined): EffectiveLimits => {
    const { limits } = limitsFromPrefs(ledger.threadLimitPrefs(), machine)
    return effectiveLimits({ stored: limits, configMaxThreads: maxThreads ?? DEFAULT_MAX_THREADS, load: machineLoad(machine), usage: usagePace(frameSamples.latestUsage(), new Date((options.now ?? Date.now)())) })
  }
  const storedThreadCap = (machine: string, maxThreads: number | undefined): number => localThreadCap(storedLimits(machine, maxThreads), 0)
  // The `auto` launch machine's candidates: each connected machine whose registry names a repo, with its reported load and cores, its live threads, and its limits. A machine with no saved
  // `settings:thread-limits:<host>` uses the hub machine's defaults: the configured `maxThreads` (else `DEFAULT_MAX_THREADS`) and twice its cores for `maxLoad`.
  // docketship#3446: a parked thread's run was interrupted or is being, so it holds no slot; `waitingByMachine` counts it for `GET /api/env`.
  const waitingByMachine = new Map<string, number>()
  if (options.allowCommands === true) {
    parkWaiting = createParkWaiting({
      threads: () => link.list(),
      interrupt: (threadId) => link.command(threadId, 'interrupt'),
      minutes: () => parkAfterMinutesOf(limitsFromPrefs(ledger.threadLimitPrefs(), frameHost).limits),
      store,
      journal,
      subjectOf: (threadId) => ledger.ledger().adopted[threadId] ?? launchesOf().find((l) => l.threadId === threadId)?.subjectKey ?? subjectOfThreadId(threadId) ?? undefined,
      now: () => new Date((options.now ?? Date.now)()),
      onChange: () => liveBus.wake(),
      log: options.log ?? (() => undefined),
    })
    void parkWaiting.load()
  }
  /** True when a non-parked thread holds a machine slot: any live run (preparing, queued, starting, running, waiting), an open subagent, or local background tasks reported by T3. */
  const isLiveThread = (t: Pick<HeldThread, 'runs' | 'subagents' | 'pendingBackgroundTasks'>): boolean =>
    t.runs.some((r) => isLiveRun(r.status))
    || t.subagents.some((s) => !isSubagentDone(s.status))
    || (t.pendingBackgroundTasks ?? 0) > 0
  /** Live threads per machine as the last `link.list()` showed them; the runner's synchronous limits read it. Refreshed by `refreshLive`. */
  const liveByMachine = new Map<string, number>()
  const countLive = (threads: readonly HeldThread[]): void => {
    liveByMachine.clear()
    waitingByMachine.clear()
    for (const t of threads) {
      if (t.stale || t.settledAt !== null || t.archivedAt !== null || t.deletedAt !== null || t.relationshipToParent === 'subagent') continue
      if (parkWaiting?.isParked(t) === true) {
        waitingByMachine.set(t.machineId, (waitingByMachine.get(t.machineId) ?? 0) + 1)
        continue
      }
      if (!isLiveThread(t)) continue
      liveByMachine.set(t.machineId, (liveByMachine.get(t.machineId) ?? 0) + 1)
    }
  }
  const refreshLive = async (): Promise<void> => countLive(await link.list())
  const machineView = (maxThreads: number | undefined): Array<MachineCandidate & { registry: readonly string[] }> => {
    const connected = new Set(link.connected())
    return link.reported().filter((m) => connected.has(m.machineId)).map((m) => {
      const limits = storedLimits(m.machineId, maxThreads)
      const load = machineLoad(m.machineId)
      // docketship#2877: the hard cap is the stored or configured `maxThreads`; with neither set a machine admits from its load and memory alone.
      const stored = limitsFromPrefs(ledger.threadLimitPrefs(), m.machineId).limits?.machine
      const hardCap = stored?.maxThreads ?? maxThreads ?? null
      // docketship#2890: the machine's stored admit load per core and free-memory floor (GB) replace the defaults in the pick.
      const admitNumbers = { admitLoadPerCore: stored?.admitLoadPerCore ?? null, admitCpuBusy: stored?.admitCpuBusy ?? null, minFreeMemoryBytes: stored?.minFreeMemoryGb === undefined ? null : stored.minFreeMemoryGb * 1024 ** 3 }
      return { machine: m.machineId, registry: m.registry, sampleAgeS: machineSampleAgeS(m.machineId), load: load?.one ?? null, cores: load?.cores ?? null, cpuBusy: machineCpuBusy(m.machineId), memoryPressure: machineMemoryPressure(m.machineId), freeMemoryBytes: machineFreeMemory(m.machineId), pendingStarts: pendingStarts.count(m.machineId), threads: liveByMachine.get(m.machineId) ?? 0, maxThreads: hardCap, maxLoad: limits.maxLoad ?? null, ...admitNumbers }
    })
  }
  const tracks = (registry: readonly string[], repo: string): boolean => registry.some((name) => name.toLowerCase() === repo.toLowerCase())
  const autoMachines = async (repo: string, maxThreads: number | undefined): Promise<MachineCandidate[]> => {
    await refreshLive()
    return machineView(maxThreads).filter((m) => tracks(m.registry, repo)).map(({ registry: _registry, ...candidate }) => candidate)
  }
  const trackingMachines = (maxThreads: number | undefined, repo?: string): MachineCandidate[] =>
    machineView(maxThreads).filter((m) => (repo === undefined ? m.registry.length > 0 : tracks(m.registry, repo))).map(({ registry: _registry, ...candidate }) => candidate)
  /** True when some machine that tracks `repo` (any machine with a registry when none is named) admits a thread: its load per core and free memory are within the admit limits and any hard cap holds. An auto Start is then not held by the default machine's own load or cap. */
  const roomOnSomeMachine = (defaultMachine: string, maxThreads: number | undefined, repo?: string): boolean => pickLaunchMachine(trackingMachines(maxThreads, repo), defaultMachine) !== undefined
  /** docketship#2877: why starts wait while every tracking machine reported a reading and none admits a thread; undefined otherwise (a machine with no reading keeps the default machine's fallback). */
  const noRoomHold = (maxThreads: number | undefined, repo?: string): string | undefined => {
    const why = noRoomReason(trackingMachines(maxThreads, repo))
    return why === undefined ? undefined : `Starts wait: no machine admits a thread (${why})`
  }
  /** The limits an auto Start or the runner is held by: the default machine's, less its load hold, with its own thread cap replaced by the connected machines' summed caps while some machine has room (`total.maxThreads` still bounds the sum). */
  const UNBOUNDED_THREADS = Number.MAX_SAFE_INTEGER
  /** docketship#3170: the thread slots of every connected machine that tracks `repo` (any machine with a registry when none is named): the sum of their own `maxThreads`, which `localThreadCap` takes as the machine cap. A machine with no `maxThreads` is bounded by its admission alone, so one such machine leaves the sum unbounded. A machine whose agent is not connected adds none. */
  const connectedThreadSlots = (maxThreads: number | undefined, repo?: string): number => {
    const caps = trackingMachines(maxThreads, repo).map((m) => m.maxThreads)
    return caps.some((cap) => cap === null) ? UNBOUNDED_THREADS : Math.min(UNBOUNDED_THREADS, caps.reduce<number>((sum, cap) => sum + (cap ?? 0), 0))
  }
  const launchLimitsOf = (base: EffectiveLimits, defaultMachine: string, maxThreads: number | undefined, repo?: string): EffectiveLimits => {
    if (!roomOnSomeMachine(defaultMachine, maxThreads, repo)) {
      const hold = base.loadHold === undefined ? noRoomHold(maxThreads, repo) : undefined
      return hold === undefined ? base : { ...base, loadHold: hold }
    }
    const { loadHold: _hold, ...rest } = base
    return { ...rest, machineMaxThreads: connectedThreadSlots(maxThreads, repo) }
  }
  /** The thread cap a Start in `repo` is held by. A press naming a machine holds on that machine's limits; an auto press holds on `launchLimitsOf`. */
  const startCapFor = async (defaultMachine: string, maxThreads: number | undefined, repo: string, machine: string | undefined): Promise<number> => {
    if (machine !== undefined) return storedThreadCap(machine, maxThreads)
    await refreshLive()
    return localThreadCap(launchLimitsOf(storedLimits(defaultMachine, maxThreads), defaultMachine, maxThreads, repo), 0)
  }
  /** Why starts wait, for the frame: the default machine's load hold, dropped while some machine has room, and naming every other machine that is over its load limit. */
  const loadHoldNow = (defaultMachine: string, maxThreads: number | undefined): string | undefined => {
    const own = storedLimits(defaultMachine, maxThreads).loadHold
    if (roomOnSomeMachine(defaultMachine, maxThreads)) return undefined
    if (own === undefined) return noRoomHold(maxThreads)
    const plain = (hold: string): string => hold.replace(/^Starts wait: /, '')
    const others = machineView(maxThreads).filter((m) => m.machine.toLowerCase() !== defaultMachine.toLowerCase()).flatMap((m) => {
      const hold = storedLimits(m.machine, maxThreads).loadHold
      return hold === undefined ? [] : [`${plain(hold)} on ${m.machine}`]
    })
    return others.length === 0 ? own : `Starts wait: ${[`${plain(own)} on ${defaultMachine}`, ...others].join('; ')}`
  }
  // docketship#2347: the story budget's limits are the saved `settings:story-budget` over the defaults, read on each check so a Settings save applies to the next launch.
  const storyBudgetLimits = () => storyBudgetFromPrefs(ledger.threadLimitPrefs()).limits
  // docketship#4213: a budget park first stores `abandoned` on a running attempt group, through the rows service, which is bound once the app exists.
  let abandonAttempts = async (_story: string): Promise<void> => undefined
  /** `issueParker` for every story budget of this hub. docketship#5370: a park's comment, question and label are written as the App, on the broker's installation token for the story's repo. */
  const storyParker = (gh: Parameters<typeof issueParker>[0]): ReturnType<typeof issueParker> => {
    const parker = issueParker(appWriter(gh), () => new Date((options.now ?? Date.now)()), options.log)
    return { ...parker, park: async (story, comment, question) => {
      await abandonAttempts(story)
      await parker.park(story, comment, question)
    } }
  }
  // The story budget the launch verbs and `POST /api/budget:turn` count in: the bridge's `createStoryBudget`, writing only the shared `story-budget:` log and its park claims.
  const hubStoryBudget = (): StoryBudget => createStoryBudget({ limits: storyBudgetLimits, store: writableSets(options.store, [], ['story-budget:*'], [], ['story-budget-park:*']), now: () => new Date((options.now ?? Date.now)()), ...storyParker(options.gh ?? { run: async () => { throw new Error('the hub has no gh login to park a story with') } }), holder: `hub:${hostname()}`, warn: options.log, onEntry: journalWriters?.budget })
  const launch: HubOptions['launch'] = options.launch === undefined ? undefined : { ...options.launch, ...(options.launch.accountSources !== undefined ? {} : { accountSources: () => frameSamples.usage() }), ...(options.launch.autoMachines !== undefined ? {} : { autoMachines: (repo: string) => autoMachines(repo, options.launch?.config.maxThreads) }), ...(options.launch.onLaunched !== undefined ? {} : { onLaunched: (machine: string) => pendingStarts.record(machine) }), ...(options.buildId === undefined || options.launch.buildId !== undefined ? {} : { buildId: options.buildId }), threadCap: options.launch.threadCap ?? ((scope) => startCapFor(options.launch?.defaultMachine ?? '', options.launch?.config.maxThreads, scope.repo, scope.machine)), ...(options.automationOwner === undefined || options.launch.mayAutostart !== undefined ? {} : { mayAutostart: () => options.automationOwner?.holds('launch') ?? Promise.resolve(false) }), sentModels: options.launch.sentModels ?? (await createStoreSentModels(store, options.log)), ...(options.launch.gh === undefined && options.gh !== undefined ? { gh: options.gh } : {}), storyBudget: options.launch.storyBudget ?? hubStoryBudget() }
// The sources every automation runner reads: the rows' sources, one read shared through `hubWorld`.
  // The commit statuses of a PR head, read with the hub's gh login; the launch runner's done-check share it.
  const commitStatuses = options.gh === undefined ? undefined : async (repo: string, sha: string): Promise<string[]> => (await options.gh!.run(['api', `repos/${repo}/commits/${sha}/statuses`, '--jq', '.[].context'])).stdout.split('\n')
  // The bridge guards only a thread docketship sent a model to: the hub's own launches record it in `hub:sent-model`, a bridge's launches in the shared `sent-model` set. The budget runner reads this one object.
  const sentModels = options.automationOwner === undefined ? undefined : launch?.sentModels ?? (await (async () => { const loading = createStoreSentModels(store, options.log); return duringStart('the sent-model set', loading, pendingSentModels(loading)) })())
  // docketship#2315: the bridge's `effectiveModelSelect()?.overflow`: the Settings override in the shared `prefs` set wins over the config's `modelSelect`; either unset reads as false.
  const overflowNow = async (): Promise<boolean> => {
    const raw = (await readSharedPrefs(readOnlyView(options.store)))[MODEL_SELECT_KEY]
    const parsed = raw === undefined ? undefined : (() => { try { return ModelSelectSchema.safeParse(JSON.parse(raw)) } catch { return undefined } })()
    const override = parsed?.success === true ? parsed.data : undefined
    return (override?.overflow ?? options.settings?.modelSelect?.()?.overflow) === true
  }
  // #2584 P4: the incremental derive over the same sources the rows and the runners read. It runs whenever the hub has a store; `incrementalDerive` makes the rows service and the runners read its rows.
  const incremental = options.hubStore === undefined ? undefined : createIncrementalDerive({
    store: options.hubStore,
    read: async () => ({ github: await readWithin('the mirror read', automationSources.github()), t3: { threads: [...(await readWithin('the thread read', automationSources.threads()))], problem: null }, ledger: automationSources.ledger(), policy: automationSources.policy() }),
    now: () => new Date((options.now ?? Date.now)()),
    random: Math.random,
    schedule: (run, delayMs) => {
      const timer = setTimeout(run, delayMs)
      timer.unref()
      return () => clearTimeout(timer)
    },
    log: options.log,
    // With the flag off nothing reads these rows but the full check, so commits ask for a pass at most every 30 s instead of every 5 s.
    ...(options.incrementalDerive === true ? {} : { passSpacingMs: 30_000 }),
    // What the store does not hold: the shared ledger's other sets, the policy, and the marker-ref states in the mirror's meta (#2739). Store commits cover issues, PRs, threads and the launch and automation records.
    // The repos switched off in the shared prefs leave the snapshot (`github.disabledRepos`), so that pref moves this gate and not only the ledger's.
    // #3710: the shared `reviewed` set's version moves it too, so a mark runs a pass.
    // docketship#4794: a feature map moves no store record, so its states move the gate, and the pass derives the issues of each repo whose state moved.
    gate: () => [JSON.stringify(rows.policy?.() ?? null), github.markerRefsVersion(), ledger.disabledRepos().join(','), String(reviewed?.version() ?? 0), JSON.stringify([...github.featureMapStates()])].join('|'),
    repoInputs: github.featureMapStates,
    // docketship#2989: the ledger's version moves for a snooze, an adopted binding or another bridge's launch; a pass for it reads no issue, PR or launch record it does not name.
    ledgerGate: () => String(ledger.version()),
    // docketship#3137: a deploy can change any row's value with no store change, so a start under another build derives every row before it trusts the stored ones.
    ...(options.buildId === undefined ? {} : { rulesVersion: options.buildId }),
  })
  keepClosedIssue = deployWaitKeeper((subject) => incremental?.automation()?.ofThreadsAnyCase([subject]) ?? ledger.ledger().automation.filter((r) => r.threadId.toLowerCase() === subject.toLowerCase()))
  const readsIncremental = options.incrementalDerive === true && incremental !== undefined
  // docketship#2648: the runners converted to evaluate changed subjects read this feed; each takes the subjects the incremental derive touched since its last pass. Without a hub store there is no derive to feed from, and those runners do not start.
  const rowFeed = incremental === undefined ? undefined : createRowFeed(incremental)
  const automationSources: AutomationSources = {
    ...(commitStatuses === undefined ? {} : { doneCheckStatuses: commitStatuses }),
    ...(readsIncremental ? { incrementalRows: async () => (await incremental.derived()).rows } : {}),
    ...(rowFeed === undefined ? {} : { rowFeed }),
    github: async () => (await readGithubSnapshot(github, rows, new Date((options.now ?? Date.now)()))).github,
    threads: async () => (await link.list()).map(threadFactsOf),
    ledger: ledger.ledger,
    policy: rows.policy ?? (() => ({ repos: {} })),
    startQueue: ledger.startQueue,
    autostartRepos: ledger.autostartRepos,
    version: () => [github.version(), link.version(), ledger.version(), JSON.stringify(rows.policy?.() ?? null)].join('|'),
    // The agent link's own report, the same one the message class reads.
    pendingRequests: () => pendingRequestThreads(link),
    // The same report, for the settle guard of a hand thread.
    scheduledTasks: () => scheduledTaskThreads(link),
    // With launch settings the hub reads the stored limits the launch class reads (`limitsNow` in automation-launch.ts).
    // The budget class's inputs, read-only. The story-budget log goes through a view that cannot write, one object per refresh. The providers read the same `sentModels` object the budget runner gets (the hub's `sent-model` record), then the shared set.
    // The park needs the hub's gh login, as the runner's does.
    storyBudget: () => readOnlyStoryBudget({ limits: storyBudgetLimits, store: readOnlyView(options.store), now: () => new Date((options.now ?? Date.now)()) }),
    providers: (threads) => sentModelProfiles({ sentModels: sentModels ?? launch?.sentModels, shared: readOnlyView(options.store) }, threads),
    ...(options.gh === undefined ? {} : { ghAvailable: () => true }),
    disabledRepos: ledger.disabledRepos,
    ...(launch === undefined ? {} : {
      threadLimits: () => ({ maxThreads: localThreadCap(launchLimitsOf(storedLimits(launch.defaultMachine, launch.config.maxThreads), launch.defaultMachine, launch.config.maxThreads), 0) }),
      // docketship#2457: the hour's autostart budget the launch runner reads (`autostartsLastHour` in automation-launch.ts), over the same stored limits and shared `autostart-launch` entries.
      autostartBudget: (at: Date) => autostartBudgetNow({ limits: launchLimitsOf(storedLimits(launch.defaultMachine, launch.config.maxThreads), launch.defaultMachine, launch.config.maxThreads), launches: ledger.autostartLaunches(), machine: launch.defaultMachine, at }),
      // The launch runner's probes and lane reads (`probes` and `laneOf` of its options below).
      // docketship#2315: the build id and the overflow setting the launch runner reads.
      launchProbes: () => ({ instanceEnabled: (instance: string) => launch.config.providers.some((p) => p.instanceId === instance), projectResolves: () => link.connected().length > 0, t3Answers: (machine: string | undefined) => link.t3Answers(machine), ...(options.buildId === undefined ? {} : { buildId: options.buildId }) }),
      overflow: overflowNow,
      laneOf: (threadId: string) => {
        const sent = launch.sentModels?.get(threadId)
        return sent === undefined ? null : laneOfInstance(sent.instanceId)
      },
      // docketship#3803: the account the thread ran on, and the Claude accounts the provider catalog lists.
      instanceOf: (threadId: string) => launch.sentModels?.get(threadId)?.instanceId ?? null,
      claudeInstances: () => launch.config.providers.map((p) => p.instanceId).filter((id) => laneOfInstance(id) === 'claude'),
    }),
  }
  // docketship#2255: the settle class runs here while the hub holds `automation:owner:settle`; with the lease not held its pass sends nothing. It needs the command verbs on, as every effect is a command to an agent.
  const curatorInputs = options.curator
  const curator = curatorInputs === undefined || options.hubStore === undefined ? undefined : createCurator({ curator: curatorInputs.curator, digest: curatorInputs.digest ?? ((threadId) => link.digest(threadId)), facts: (threadId) => curatorInputs.facts(threadId, subjectOfThread(threadId)), lessons: options.hubStore.lessons, runs: options.hubStore.curator, now: options.now ?? Date.now, warn: options.log ?? (() => undefined), onFinal: (threadId) => outcomeFold?.onCuratorFinal(threadId) })
  const sweepGh = github.readGh ?? options.gh
  const settleRunner = options.allowCommands !== true || options.automationOwner === undefined || rowFeed === undefined ? undefined : createSettleRunner({
    sources: { ...automationSources, rowFeed },
    holds: () => options.automationOwner?.holds('settle') ?? Promise.resolve(false),
    threads: link,
    journal: journalWriters?.delivery,
    automation: finalGuard,
    ...(options.gh === undefined ? {} : { cancelledStory: cancelledStoryWith(appWriter(options.gh)), markers: options.gh }),
    afterWrite: () => ledger.settle(),
    // docketship#5286: the closed-subject sweep needs a GitHub read; every other read is the hub's own.
    ...(sweepGh === undefined ? {} : {
      closedSweep: {
        state: (_subject: string, kind: 'story' | 'epic' | 'pr', repo: string, number: number) => readSubjectState(sweepGh, kind, repo, number),
        related: (_subject: string, kind: 'story' | 'epic' | 'pr', repo: string, number: number) => readRelatedSubjects(sweepGh, kind, repo, number),
        rowLog: async (subject: string) => {
          const unread: string[] = []
          const entries = await readSharedRowLog(readOnlyView(options.store), subject, (line) => void unread.push(line))
          if (unread.length > 0) throw new Error(unread.join('; '))
          return entries
        },
        pendingRequests: () => pendingRequestThreads(link),
      },
    }),
    ...(curator === undefined ? {} : { onSettled: (threadId: string) => curator.onSettled(threadId) }),
    ...(writes === undefined ? {} : { claims: writes.effects }),
    serves: async (threadId, kind) => {
      const held = await link.get(threadId)
      return held !== undefined && link.serves(held.machineId, kind)
    },
    parked: async (threadId) => parkedRead?.(threadId),
    // docketship#4089: a repo's verify command runs on the machine whose agent holds the thread. An agent that is gone or does not serve `verify` reads as offline, and a branch no worktree holds reads as no worktree.
    verify: async (run) => {
      const held = await link.get(run.threadId)
      if (held === undefined || !link.serves(held.machineId, 'verify')) return { kind: 'not-run', why: 'agent-offline' }
      try {
        const reply = await link.verifyOn(held.machineId, { repo: run.repo, branch: run.branch, cmd: run.cmd, timeoutMs: run.timeoutMs, ...(run.previousSha === null ? {} : { previousSha: run.previousSha }) })
        return reply.verify === undefined ? { kind: 'not-run', why: 'agent-offline' } : { kind: 'ran', report: reply.verify }
      } catch (error) {
        if (error instanceof NotFound) return { kind: 'not-run', why: 'no-worktree' }
        throw error
      }
    },
    newId: randomUUID,
    now: () => new Date((options.now ?? Date.now)()),
    warn: options.log,
  })
  // The classes whose runner exists on this hub; `serve-live` hands this set to the owner leases as `canRun`, so a lease is taken only for a class something runs. A class story adds its class here where it builds its runner.
  if (settleRunner !== undefined) options.builtRunners?.add('settle')
  // docketship#2258: the budget class over the shared story-budget store (the bridge's own `createStoryBudget`, the bridge's keys), with the hub's login for the park.
  const budgetRunner = options.automationOwner === undefined || sentModels === undefined || options.allowCommands !== true || options.gh === undefined || rowFeed === undefined ? undefined : createBudgetRunner({ startLoop, rowFeed,
    sentModel: async (threadId) => sentModels.get(threadId) ?? readSharedSentModel(readOnlyView(options.store), threadId),
    threads: link,
    github: async () => (await readGithubSnapshot(github, rows, new Date((options.now ?? Date.now)()))).github,
    ledger: ledger.ledger,
    budget: createStoryBudget({ limits: storyBudgetLimits, store: options.store, now: () => new Date((options.now ?? Date.now)()), ...storyParker(options.gh), holder: `hub-${hostname()}`, warn: options.log, onEntry: journalWriters?.budget }),
    journal: journalWriters?.delivery,
    automation: automationWriter(),
    claims: createEffectClaims({ store: writableSets(options.store, [], [], ['effect:*']), holder: `hub-${hostname()}`, warn: options.log, now: () => new Date((options.now ?? Date.now)()), sameHolder: (other) => isThisHub(other, hostname()), onHeld: claimStuckHook(heal) }),
    holds: () => options.automationOwner?.holds('budget') ?? Promise.resolve(false),
    serves: async (threadId, kind) => {
      const held = await link.get(threadId)
      return held !== undefined && link.serves(held.machineId, kind)
    },
    gh: options.gh,
    onBudgetStop: (story) => abandonAttempts(story),
    now: () => new Date((options.now ?? Date.now)()),
    newId: randomUUID,
    warn: options.log,
    log: options.log,
  })
  // docketship#2257: the GitHub class over the hub's mirror, the agent link and the merged ledger, writing with the hub machine's login. It is built only with every input wired (`missingGithubInputs`).
  const { repoDirOf, ...givenGithubInputs } = options.githubInputs ?? {}
  const githubReadGh = github.readGh ?? options.gh
  const githubInputs: GithubInputs | undefined = options.githubInputs === undefined ? undefined : {
    pendingRequests: () => pendingRequestThreads(link),
    ...(repoDirOf === undefined || githubReadGh === undefined ? {} : { postMergeTrigger: createPostMergeTrigger({ gh: githubReadGh, automation: automationWriter(), repoDirOf, now: () => new Date((options.now ?? Date.now)()), newId: randomUUID }) }),
    // The recovery's wake is a message-class effect: it sends through the message runner built below, and does nothing where that runner does not exist (the github runner calls it only while the hub holds both leases).
    ...(githubReadGh === undefined ? {} : {
      recoverStaleChecks: createStaleChecksRecovery({
        threads: async () => {
        const held = await link.list()
        countLive(held)
        return held.map(threadFactsOf)
      },
        prChecks: (pr, tiers) => readPrChecks(githubReadGh, pr, tiers),
        wake: async (action, event, value) => (messageRunner === undefined ? { outcome: 'skipped' } : messageRunner.recoveryWake(action, event, value)),
        automation: automationWriter(),
        holds: () => options.automationOwner?.holds('github') ?? Promise.resolve(false),
        now: () => new Date((options.now ?? Date.now)()),
        newId: randomUUID,
        warn: options.log,
      }),
    }),
    ...givenGithubInputs,
  }
  const githubMissing = missingGithubInputs(githubInputs)
  if (options.automationOwner !== undefined && options.allowCommands === true && options.gh !== undefined && githubWrites !== undefined && githubMissing.length > 0) options.log(`hub: the github class is not built; missing inputs: ${githubMissing.join(', ')}`)
  // A timer's delay is a 32-bit count of milliseconds; a longer one fires at once. `RowDeadlines` arms again when its timer fires early.
  const MAX_TIMER_MS = 2 ** 31 - 1
  // docketship#4086: the merge batch notes each read of a candidate's checks here; `GET /api/merge-lane` reads them back for the picker's lane card.
  const batchProgress = createBatchCheckProgress()
  // docketship#2610: `merge-stalled` hangs one deadline on each auto PR row (`RowDeadlines`, one `setTimeout` each, cancelled when the row stops being auto). The rows are the github class's last pass; the PRs are read fresh when a deadline fires.
  const githubClaims = createEffectClaims({ store: options.store, holder: `hub-${hostname()}`, warn: options.log, now: () => new Date((options.now ?? Date.now)()), sameHolder: (other) => isThisHub(other, hostname()), onHeld: claimStuckHook(heal) })
  let mergeRows: readonly Row[] = []
  const mergeStalled = createMergeStalled({
    heal,
    deadlines: createRowDeadlines({
      now: () => (options.now ?? Date.now)(),
      schedule: (fire, delayMs) => {
        const timer = setTimeout(fire, Math.min(delayMs, MAX_TIMER_MS))
        timer.unref()
        return () => clearTimeout(timer)
      },
    }),
    read: async () => ({ rows: mergeRows, prs: (await readGithubSnapshot(github, rows, new Date((options.now ?? Date.now)()))).github.prs }),
    claims: githubClaims,
    releaseClaim: claimStuckHook(heal),
    holds: () => options.automationOwner?.holds('github') ?? Promise.resolve(false),
    now: () => (options.now ?? Date.now)(),
    warn: options.log,
    lane: { records: () => ledger.ledger().automation, policy: () => (rows.policy ?? (() => ({ repos: {} })))(), autostartRepos: ledger.autostartRepos },
    recordsOf: (subject) => incremental?.automation()?.ofThreads([subject]) ?? ledger.ledger().automation.filter((r) => r.threadId === subject),
  })
  // docketship#4082: a repo's `merge_freeze` windows hang a deadline at each edge on their own `RowDeadlines`; the close runs one github pass, so the PR a freeze held merges with no wait for the minute tick.
  const mergeFreeze = createMergeFreeze({
    deadlines: createRowDeadlines({
      now: () => (options.now ?? Date.now)(),
      schedule: (fire, delayMs) => {
        const timer = setTimeout(fire, Math.min(delayMs, MAX_TIMER_MS))
        timer.unref()
        return () => clearTimeout(timer)
      },
    }),
    now: () => (options.now ?? Date.now)(),
    onEdge: (repo, edge) => void githubRunner?.pass().catch((error: unknown) => options.log(`hub: merge_freeze ${edge} for ${repo}: pass failed: ${error instanceof Error ? error.message : String(error)}`)),
  })
  const lanePolicy = rows.policy ?? (() => ({ repos: {} }))
  // docketship#3983: `queue-ejected` hangs one deadline on each PR row with a `merge-queued` record and no `merge-landed` one, on its own `RowDeadlines` (keyed by the same PR subject as `merge-stalled`'s). The live read is one GraphQL call.
  const queueEjected = githubReadGh === undefined ? undefined : createQueueEjected({
    deadlines: createRowDeadlines({
      now: () => (options.now ?? Date.now)(),
      schedule: (fire, delayMs) => {
        const timer = setTimeout(fire, Math.min(delayMs, MAX_TIMER_MS))
        timer.unref()
        return () => clearTimeout(timer)
      },
    }),
    recordsOf: (subject) => incremental?.automation()?.ofThreads([subject]) ?? ledger.ledger().automation.filter((r) => r.threadId === subject),
    readPr: (repo, number) => readQueueState(githubReadGh, repo, number),
    record: (record, commandId) => automationWriter().record(commandId, record),
    afterWrite: () => ledger.settle(),
    // docketship#5009: the repair files or comments its `self-heal` story like a repair that goes through `heal.run`.
    escalate: (repair) => heal.escalate(repair),
    now: () => (options.now ?? Date.now)(),
    newId: randomUUID,
    warn: options.log,
  })
  // docketship#4067: a held PR whose merge GitHub refused for a repo setting gets one `heal:merge-cause-cleared` record once the setting changes; the merge lane then offers the sha again.
  const mergeRefusalClear = githubReadGh === undefined ? undefined : createMergeRefusalClear({
    recordsOf: (subject) => incremental?.automation()?.ofThreads([subject]) ?? ledger.ledger().automation.filter((r) => r.threadId === subject),
    readAutoMergeAllowed: (repo) => readAutoMergeAllowed(githubReadGh, repo),
    record: (record, commandId) => automationWriter().record(commandId, record),
    afterWrite: () => ledger.settle(),
    // docketship#5010: the repair files or comments its `self-heal` story like a repair that goes through `heal.run`.
    escalate: (repair) => heal.escalate(repair),
    now: () => (options.now ?? Date.now)(),
    newId: randomUUID,
    warn: options.log,
  })
  // docketship#4090 (reqts/policy-guards.md): each `recurring:` entry of a repo file gets one deadline (`RowDeadlines`, one `setTimeout`, no global tick). When it fires the hub files one story, or records that an open one made it skip.
  const recurringRecordsOf = (subject: string) => incremental?.automation()?.ofThreads([subject]) ?? ledger.ledger().automation.filter((r) => r.threadId === subject)
  const recurring = options.allowCommands !== true || options.gh === undefined ? undefined : createRecurring({
    deadlines: createRowDeadlines({
      now: () => (options.now ?? Date.now)(),
      schedule: (fire, delayMs) => {
        const timer = setTimeout(fire, Math.min(delayMs, MAX_TIMER_MS))
        timer.unref()
        return () => clearTimeout(timer)
      },
    }),
    claims: githubClaims,
    recordsOf: recurringRecordsOf,
    record: async (record, commandId) => {
      await automationWriter().record(commandId, record)
      await ledger.settle()
    },
    openIssues: async (repo, label) => (await github.snapshotRead.issues(repo)).filter((issue) => issue.state === 'open' && issue.labels.some((l) => l.name === label)).map((issue) => issue.number),
    file: createRecurringFiler(options.gh, () => new Date((options.now ?? Date.now)())),
    now: () => (options.now ?? Date.now)(),
    newId: randomUUID,
    warn: options.log,
  })
  if (recurring !== undefined) onRepoFile = (repo, policy) => recurring.sync(repo, policy?.recurring ?? [])
  // reqts/queue-merge-landing.md: a PR docketship queued gets `closeLinked` and the post-merge trigger once, on its merged delivery. The hooks reach both mergers (the runner's and the row verbs'); the github lease gates the steps.
  const landing = options.allowCommands !== true || options.gh === undefined || githubWrites === undefined ? undefined : (() => {
    const loginGh = options.gh
    const writeGh = githubWrites.writeGh ?? loginGh
    const landMerger = createMerger({
      gh: createMergerGh({ loginGh: { run: (args, opts) => loginGh.run(args, { timeoutMs: 30_000, ...opts, cwd: undefined }) }, readGh: github.readGh, log: options.log }),
      writeGh: { run: (args, opts) => writeGh.run(args, { timeoutMs: 30_000, ...opts, cwd: undefined }) },
      reviewed: githubWrites.reviewed,
      readIssue: async (repo, number) => void (await github.readBack(repo, [{ kind: 'issue', number }])),
      repoFile: (repo) => github.readRepoFile(repo),
    })
    return createMergeLanding({
      records: () => ledger.ledger().automation,
      automation: automationWriter(),
      claims: githubClaims,
      land: (pr) => landMerger.landMerged(pr),
      postMergeTrigger: githubInputs?.postMergeTrigger,
      holds: () => options.automationOwner?.holds('github') ?? Promise.resolve(false),
      now: () => new Date((options.now ?? Date.now)()),
      newId: randomUUID,
      warn: options.log,
    })
  })()
  if (landing !== undefined) {
    githubWrites!.landing = landing.hooks
    onMergedLanding = (pr) => landing.onMerged(pr)
  }
  // docketship#5139: merges a carried press once the checks pass on the updated head, with the same login, App reads and landing hooks as the Merge buttons.
  const pressPass = githubWrites?.presses === undefined ? undefined : createPressPass({
    gh: createMergerGh({ loginGh: { run: (args, opts) => githubWrites.gh.run(args, { timeoutMs: 30_000, ...opts, cwd: undefined }) }, readGh: github.readGh, log: options.log }),
    ...(githubWrites.writeGh === undefined ? {} : { writeGh: { run: (args, opts) => githubWrites.writeGh!.run(args, { timeoutMs: 30_000, ...opts, cwd: undefined }) } }),
    reviewed: githubWrites.reviewed,
    presses: githubWrites.presses,
    repoFile: (repo) => github.readRepoFile(repo),
    ...(landing === undefined ? {} : { landing: landing.hooks }),
    readBack: (repo, targets) => github.readBack(repo, targets),
    log: options.log,
  })
  const githubRunner = options.automationOwner === undefined || options.allowCommands !== true || options.gh === undefined || githubWrites === undefined || githubInputs === undefined || githubMissing.length > 0 || rowFeed === undefined ? undefined : createGithubRunner({ startLoop, rowFeed,
    threads: link,
    github: () => readGithubSnapshot(github, rows, new Date((options.now ?? Date.now)())),
    ledger: ledger.ledger,
    policy: rows.policy ?? (() => ({ repos: {} })),
    // docketship#5009: `batch-failed` and `batch-tree-mismatch` file or comment their `self-heal` story.
    escalate: (repair) => heal.escalate(repair),
    autostartRepos: ledger.autostartRepos,
    journal: journalWriters?.delivery,
    automation: automationWriter(),
    claims: githubClaims,
    // docketship#4084: one deadline per open merge batch, on its own `RowDeadlines` (keyed `batch:<repo>:<base>:<id>`).
    batch: {
      // docketship#4685: the local runner of `checks.batch` (`src/launch/batch-check.ts`) on the machine that holds the checkout, the one done-check runs on. `agentCheck` is built below; the lane calls these only once it runs.
      checkRunner: {
        run: async (input) => {
          const machineId = launch?.defaultMachine
          if (machineId === undefined || !link.serves(machineId, 'check')) throw new Error('no connected agent serves the check command')
          return agentCheck.run({ ...input, check: 'batch-check', machineId })
        },
        abort: async (input) => {
          const machineId = launch?.defaultMachine
          if (machineId !== undefined) await agentCheck.abort({ ...input, check: 'batch-check', machineId })
        },
      },
      progress: batchProgress,
      deadlines: createRowDeadlines({
        now: () => (options.now ?? Date.now)(),
        schedule: (fire, delayMs) => {
          const timer = setTimeout(fire, Math.min(delayMs, MAX_TIMER_MS))
          timer.unref()
          return () => clearTimeout(timer)
        },
      }),
    },
    ...(landing === undefined ? {} : { landing: landing.hooks }),
    // docketship#4566: the lane runs a repo's `pre_merge` command (read from its file at the base tip) before each merge; a Merge press does not, since the row verbs' merger has no hook.
    ...(repoDirOf === undefined || githubReadGh === undefined ? {} : { preMerge: livePreMerge({ gh: githubReadGh, repoDirOf }) }),
    onMergeRefused: (subject, headSha, reason) => mergeStalled.noteRefused(subject, headSha, reason),
    onRows: (rows) => {
      mergeRows = rows
      mergeStalled.sync(rows)
      queueEjected?.sync(rows)
      mergeFreeze.sync(lanePolicy())
      mergeRefusalClear?.sync(rows)
    },
    ...(onIssueClosed === undefined ? {} : { onStoryClosed: onStoryClosedHooks }),
    holds: () => options.automationOwner?.holds('github') ?? Promise.resolve(false),
    holdsMessage: () => options.automationOwner?.holds('message') ?? Promise.resolve(false),
    serves: async (threadId, kind) => {
      const held = await link.get(threadId)
      return held !== undefined && link.serves(held.machineId, kind)
    },
    gh: options.gh,
    ...(githubWrites.writeGh === undefined ? {} : { writeGh: githubWrites.writeGh }),
    readGh: github.readGh,
    reviewed: githubWrites.reviewed,
    repoFile: (repo) => github.readRepoFile(repo),
    readBack: (repo, targets) => github.readBack(repo, targets),
    changed: (repo) => void github.refreshRepo(repo).catch((error: unknown) => options.log(`hub: refresh of ${repo} failed: ${error instanceof Error ? error.message : String(error)}`)),
    inputs: githubInputs,
    now: () => new Date((options.now ?? Date.now)()),
    newId: randomUUID,
    warn: options.log,
    log: options.log,
  })
  if (githubRunner !== undefined) onCommitChecked = (commit) => githubRunner.commitChecked(commit.repo, commit.sha)
  // docketship#2256: the message class over the agent link (message, settle and stop-wakes commands), the merged ledger and the shared claims. The pending-request report and the wake receipt read are the link's own (`receipt` command); the wake text and the nudge switch come from the caller (`messageInputsOf`).
  // docketship#2364, #2977: the hub machine's id; the wall frame names it, and the message runner compares each thread's machine with it.
  const frameHost = launch?.defaultMachine ?? hostname()
  const messageInputs = options.messageInputs === undefined ? undefined : { pendingRequests: () => pendingRequestThreads(link), wakeReceipt: (threadId: string, messageId: string) => link.receipt(threadId, messageId), ...options.messageInputs }
  const messageMissing = missingMessageInputs(messageInputs)
  if (options.automationOwner !== undefined && options.allowCommands === true && options.gh !== undefined && messageInputs !== undefined && messageMissing.length > 0) options.log(`hub: the message class is not built; missing inputs: ${messageMissing.join(', ')}`)
  const messageRunner = options.automationOwner === undefined || options.allowCommands !== true || options.gh === undefined || writes === undefined || sentModels === undefined || messageInputs === undefined || messageMissing.length > 0 || rowFeed === undefined ? undefined : createMessageRunner({
    sources: { ...automationSources, rowFeed },
    holds: () => options.automationOwner?.holds('message') ?? Promise.resolve(false),
    threads: link,
    journal: journalWriters?.delivery,
    automation: finalGuard,
    claims: writes.effects,
    // docketship#5334: a hand thread's hold is the only trace of why it stays open, and `explain hand:<id>` reads it from this log.
    onHandHold: (threadId, reason) => writes.recordAutomation(`hand:${threadId}`, { rule: 'settle-hand', outcome: 'skipped', detail: reason }),
    inputs: messageInputs as MessageInputs,
    hubMachine: frameHost,
    serves: async (threadId, kind) => {
      const held = await link.get(threadId)
      return held !== undefined && link.serves(held.machineId, kind)
    },
    storyBudget: createStoryBudget({ limits: storyBudgetLimits, store: options.store, now: () => new Date((options.now ?? Date.now)()), ...storyParker(options.gh), holder: `hub-${hostname()}`, warn: options.log, onEntry: journalWriters?.budget }),
    providerOf: async (threadId) => {
      const sent = (await sentModels.get(threadId)) ?? (await readSharedSentModel(readOnlyView(options.store), threadId))
      return sent === undefined ? undefined : profileFor(sent)
    },
    readyStory: async (subject) => {
      const match = /^story:([^/]+\/[^#]+)#(\d+)$/.exec(subject)
      if (match?.[1] === undefined || match[2] === undefined) throw new Error(`cannot return ${subject} to ready: no single story`)
      await setStoryStatusAsync(match[1], Number(match[2]), { status: 'ready', reason: UNDELIVERED_WAKE_REASON }, appWriter(options.gh!))
    },
    prState: (pr) => readPrState(options.gh!, pr),
    refState: (ref) => readRefState(github.readGh ?? options.gh!, ref),
    afterWrite: () => ledger.settle(),
    newId: randomUUID,
    now: () => new Date((options.now ?? Date.now)()),
    warn: options.log,
  })
  if (messageRunner !== undefined) options.builtRunners?.add('message')
  if (budgetRunner !== undefined) options.builtRunners?.add('budget')
  if (githubRunner !== undefined) options.builtRunners?.add('github')
  // #2364: the wall frame's reads. The hub machine's limits come from the shared thread-limit prefs, and the autostart pause writes those prefs (the bridges read them too) through a store scoped to the `prefs` set and its change log.
  const prefsStore = writableSets(options.store, ['prefs'], ['prefs:changes'])
  if (options.allowCommands === true) {
    const epicPhase = createEpicPhaseSync({
      log: createEpicPhaseLog({ store: writableSets(options.store, [EPIC_PHASE_LOG_SET]), now: () => new Date((options.now ?? Date.now)()), warn: options.log }),
      read: async () => (await readGithubSnapshot(github, rows, new Date((options.now ?? Date.now)()))).github.issues,
      warn: options.log,
    })
    onEpicPhaseSync = () => epicPhase.wake()
  }
  const frame: HubOptions['frame'] = {
    samples: frameSamples,
    defaultCap: defaultCapNow,
    now: () => new Date((options.now ?? Date.now)()),
    host: frameHost,
    cap: () => storedThreadCap(frameHost, launch?.config.maxThreads),
    loadHold: () => (launch === undefined ? storedLimits(frameHost, undefined).loadHold : loadHoldNow(frameHost, launch.config.maxThreads)),
    limits: (machine = frameHost) => limitsFromPrefs(ledger.threadLimitPrefs(), machine).limits,
    autostartLaunches: () => ledger.autostartLaunches(),
    ...(options.openrouterBudget === undefined ? {} : { openrouterBudget: options.openrouterBudget }),
    ...(options.allowCommands !== true ? {} : {
      writePrefs: async (set, remove) => {
        if (Object.keys(set).length > 0) await prefsStore.putRecords('prefs', Object.fromEntries(Object.entries(set).map(([key, value]) => [key, { value }])))
        if (remove.length > 0) await prefsStore.deleteRecords('prefs', [...remove])
        // The bridges' shared prefs keep the last 1000 change entries (`PREFS_LOG_MAX_LEN` in src/state/shared-prefs.ts).
        for (const key of [...Object.keys(set), ...remove]) await prefsStore.append('prefs:changes', { key }, 1000)
        await ledger.settle()
      },
    }),
  }
  // docketship#2362: the page's Refresh button (`POST /api/system:refresh`) reads every served repo again, through the per-repo read window, and the shared state again. It is not awaited: the new rows arrive over the live events.
  // #2647: the repos are read one at a time with `backfillSpacingMs` between two reads, as the periodic pass does. A click while an earlier click's reads are still going starts no second run.
  // #2651: the button and the periodic pass read through one gate, so a click during a pass starts its first read `backfillSpacingMs` after the pass's latest read.
  const spacingMs = options.backfillSpacingMs ?? DEFAULT_BACKFILL_SPACING_MS
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const readClock = options.now ?? Date.now
  /** The reads of the pass and the button queue here, one at a time. */
  let readQueue: Promise<unknown> = Promise.resolve()
  /** When the latest gated read ended (a failed read counts); none before the first. */
  let lastReadEndedAt: number | undefined
  const spacedRead = <T>(read: () => Promise<T>): Promise<T> => {
    const turn = readQueue.then(async () => {
      if (lastReadEndedAt !== undefined) {
        const wait = lastReadEndedAt + spacingMs - readClock()
        if (wait > 0) await sleep(wait)
      }
      try {
        return await read()
      } finally {
        lastReadEndedAt = readClock()
      }
    })
    readQueue = turn.catch(() => undefined)
    return turn
  }
  let refreshing = false
  const refreshRepos = async (whole = false): Promise<void> => {
    refreshing = true
    try {
      for (const repo of repos()) {
        if (stopped) return
        await spacedRead(() => github.refreshRepo(repo, whole ? { whole: true } : undefined)).catch((error: unknown) => options.log(`hub: refresh of ${repo} failed: ${error instanceof Error ? error.message : String(error)}`))
      }
    } finally {
      refreshing = false
    }
  }
  const refresh = ({ whole }: { whole: boolean } = { whole: false }): void => {
    if (!refreshing) void refreshRepos(whole)
    void ledger.settle().catch((error: unknown) => options.log(`hub: refresh of the shared state failed: ${error instanceof Error ? error.message : String(error)}`))
  }
  // #2584 P4: with the flag on and no stored rows, the first derive finishes before the hub listens, so no request reads an empty store; with it off the derive runs in the background and only its full check's log matters.
  // #2763: with stored rows the hub listens at once and serves them; the first derive begins after the first rows read, or after the grace.
  if (readsIncremental) {
    const first = incremental.start({ firstPassGraceMs: FIRST_PASS_GRACE_MS })
    if (incremental.servesStored()) void first.catch((error: unknown) => options.log(`incremental derive: start failed: ${error instanceof Error ? error.message : String(error)}`))
    else await duringStart('the first derive of the rows', first, undefined)
  } else void incremental?.start().catch((error: unknown) => options.log(`incremental derive: start failed: ${error instanceof Error ? error.message : String(error)}`))
  // The feed wakes on the bus and on every commit the hub store reports (mirror, thread, ledger and row writes); the returned function ends both with the app.
  const liveWake = (wake: () => void): (() => void) => {
    const offBus = liveBus.subscribe(wake)
    const offStore = options.hubStore?.onCommit(() => wake())
    return () => {
      offBus()
      offStore?.()
    }
  }
  // docketship#2951: `GET /api/env`. The machines are the connected agents with a fresh load report, read with the same readings the launch gate uses (`machineLoad`, `machineFreeMemory`, `storedLimits`).
  // docketship#2982: the pace chips' two feeds read through the hub's `gh` (the App token when one covers the repo), each repo at most once per backfill window. A feed `options.env` gives wins.
  const envGh = github.readGh ?? options.gh
  const envFeeds = envGh === undefined ? undefined : createEnvFeeds({ gh: envGh, repos, defaultBranch: async (repo) => (await github.mirror.meta(repo))?.defaultBranch ?? null, now: () => new Date((options.now ?? Date.now)()), windowMs: options.backfillIntervalMs ?? DEFAULT_BACKFILL_INTERVAL_MS, warn: options.log })
  const env: HubOptions['env'] = {
    ...(envFeeds === undefined ? {} : { mergedAt: envFeeds.mergedAt, mergedByRepo: envFeeds.mergedByRepo, ciRuns: envFeeds.ciRuns }),
    ...options.env,
    // docketship#3489: develop's head per served repo, from the mirror's branch heads; a repo the mirror has not read yet is left out.
    developHeads: async () => (await Promise.all(repos().map(async (repo) => ({ repo, sha: developHeadOf(await github.mirror.meta(repo)) })))).flatMap((head) => (head.sha === null ? [] : [{ repo: head.repo, sha: head.sha }])),
    releaseHolds: () => releases.held(),
    now: () => new Date((options.now ?? Date.now)()),
    reserveSlots: () => storedLimits(frameHost, undefined).reserveSlots,
    // docketship#2955: work left reads the epic phase log (story counts at Build start) and the stored priority orders.
    phaseLog: () => readEpicPhaseRows(options.store),
    orders: async () => Object.entries(ledger.threadLimitPrefs()).flatMap(([key, value]) => { const order = key.startsWith(STORY_ORDER_PREFIX) ? parseRepoOrder(value) : null; return order === null ? [] : [order] }),
    // The owner, 2026-11-25: every machine the hub knows with no load tile, so System health shows it down instead of dropping it.
    machinesDown: async () => {
      const known = [...new Set([...link.connected(), ...link.reported().map((m) => m.machineId)])]
      const withLoad = link.connected().filter((machine) => machineLoad(machine) !== null)
      const ages = new Map(await Promise.all(known.map(async (machine) => [machine, await link.lastSeenAgeS(machine)] as const)))
      return machinesDownOf({ known, connected: link.connected(), withLoad, lastSeenAgeS: ages })
    },
    machines: async () => {
      await refreshLive()
      return link.connected().flatMap((machine) => {
        const load = machineLoad(machine)
        if (load === null) return []
        const stored = limitsFromPrefs(ledger.threadLimitPrefs(), machine).limits?.machine
        const total = [...frameSamples.resources()].find(([id]) => id.toLowerCase() === machine.toLowerCase())?.[1]?.reading.totalMemoryBytes ?? null
        return [{ machine, loadOne: load.one, cores: load.cores, cpuBusy: machineCpuBusy(machine), maxLoad: storedLimits(machine, launch?.config.maxThreads).maxLoad ?? null, freeMemoryBytes: machineFreeMemory(machine), totalMemoryBytes: total, threads: liveByMachine.get(machine) ?? 0, waiting: waitingByMachine.get(machine) ?? 0, maxThreads: stored?.maxThreads ?? launch?.config.maxThreads ?? null }]
      })
    },
  }
  // docketship#2980: `GET /api/bugs` reads merged PRs on the App token (the login when no installation covers the repo); `POST /api/bugs:retier` writes on the login, as every GitHub write does.
  const bugReadGh = github.readGh ?? options.gh
  const bugs: HubOptions['bugs'] = bugReadGh === undefined ? undefined : { mergedPrs: ghMergedPrs(bugReadGh), ...(githubWrites === undefined ? {} : { gh: githubWrites.gh }) }
  // docketship#4855: the lessons this hub promotes with no press. It needs what the launch runner needs, the lesson store and the `gh` login that plans a rule path; without them each lesson keeps its Promote card.
  const lessonPolicies = () => rows.policy?.() ?? { repos: {} }
  const lessonAutoPromote = options.hubStore === undefined || githubWrites === undefined || options.automationOwner === undefined || writes === undefined || launch === undefined || rowFeed === undefined ? undefined : createLessonAutoPromote({
    lessons: options.hubStore.lessons,
    gh: githubWrites.gh,
    now: () => (rows.now ?? (() => new Date((options.now ?? Date.now)())))().getTime(),
    policies: lessonPolicies,
    policy: (repo) => lessonPolicyOf(lessonPolicies(), repo),
    log: options.log,
  })
  // docketship#138: the readiness run lists each auto PR row `merge-stalled` named, read from the rows of the last github pass and the ledger's heal records.
  const runReadinessCheck = options.readiness
  const readinessProbes: Pick<LiveProbes, 'stalledMerges'> = { stalledMerges: async () => stalledMergesOf(mergeRows, ledger.ledger().automation) }
  // docketship#303: the optional daily status review. One deadline while the owner's setting is on; it reads the held issues, PRs and every registered repo's rows once per due day, under an effect claim.
  let statusRowsOf: (repo: string) => Promise<StatusReviewRow[]> = async () => []
  // docketship#317: the Review press of a PR row, bound once `callRow` exists below.
  let statusReviewPress: (prKey: string) => Promise<void> = async () => { throw new Error('the hub is not serving rows yet') }
  let statusReviewRetry: (key: string) => Promise<void> = async () => { throw new Error('the hub is not serving rows yet') }
  /** Why each ready story of a repo has not started, as the Priority page reads it. */
  let readyNotesOf: (repo: string) => Promise<Array<[string, string | null]>> = async () => []
  /** The held issues, PRs, rows and threads of every registered repo, or of `only`. The review reads every repo; a repair's fresh read names the one repo of its case. */
  const collectStatus = async (only?: string): Promise<StatusReviewInput> => {
    const now = new Date((options.now ?? Date.now)())
    const { github: held } = await readGithubSnapshot(github, rows, now)
    const rowLists = await Promise.all((only === undefined ? github.repos() : [only]).map((repo) => statusRowsOf(repo)))
    // docketship#316: the threads the hub holds, read once with the rows; the review lists mismatches with them.
    const threads = (await link.list()).map(threadFactsOf)
    const merged = ledger.ledger()
    const readyNotes = new Map((await Promise.all((only === undefined ? github.repos() : [only]).map((repo) => readyNotesOf(repo)))).flat())
    return { now, issues: held.issues, prs: held.prs, rows: rowLists.flat(), threads, launches: startedLaunches(merged), automation: merged.automation, readyNotes }
  }
  const statusRepairs = options.allowCommands !== true || options.automationOwner === undefined ? undefined : {
    heal,
    holds: (automationClass: 'settle' | 'launch') => options.automationOwner?.holds(automationClass) ?? Promise.resolve(false),
    // The thread, the row and the PR are read again from the held state, for the one repo of the case, and the same review that listed the case must list it again.
    recheck: async (stall: ReviewStall) => {
      const repo = github.repos().find((name) => stall.subject.toLowerCase().includes(`:${name.toLowerCase()}#`))
      return reviewStalls(await collectStatus(repo)).some((again) => again.kind === stall.kind && again.subject.toLowerCase() === stall.subject.toLowerCase() && again.threadId === stall.threadId && again.headSha === stall.headSha)
    },
    settle: async (threadId: string, rule: 'settle-closed' | 'settle-superseded') => void (await link.command(threadId, 'settle', undefined, undefined, undefined, undefined, rule)),
    review: (prKey: string) => statusReviewPress(prKey),
    retry: (key: string) => statusReviewRetry(key),
  }
  const auditSource = options.hubStore === undefined || options.gh === undefined ? undefined : { github: auditGitHub(options.gh), store: options.hubStore.scorecard }
  const sourcedScores = options.hubStore === undefined || options.auditSources === undefined ? undefined : { ...options.auditSources, store: options.hubStore.scorecard }
  const statusReview = options.allowCommands !== true ? undefined : createStatusReview({
    deadlines: createRowDeadlines({
      now: () => (options.now ?? Date.now)(),
      schedule: (fire, delayMs) => {
        const timer = setTimeout(fire, Math.min(delayMs, MAX_TIMER_MS))
        timer.unref()
        return () => clearTimeout(timer)
      },
    }),
    claims: githubClaims,
    setting: async () => readStatusReviewSetting((await readSharedPrefs(readOnlyView(options.store)))[STATUS_REVIEW_KEY]),
    recordsOf: recurringRecordsOf,
    record: async (record, commandId) => {
      await automationWriter().record(commandId, record)
      await ledger.settle()
    },
    collect: () => collectStatus(),
    ...(statusRepairs === undefined ? {} : { repairs: statusRepairs }),
    // docketship#407: the nightly review also measures the GitHub-sourced audit scores of every registry repo, when the hub keeps a store and has a `gh`.
    // docketship#408: and the scores whose source is billing, transcripts, the night's evals or the slop catalog, for each repo that has the source.
    ...(auditSource === undefined && sourcedScores === undefined ? {} : {
      measure: async (night: { evals: EvalNightReport | undefined }) => {
        const now = () => new Date((options.now ?? Date.now)())
        if (auditSource !== undefined) {
          const result = await measureAuditScores({ repos: github.repos(), github: auditSource.github, store: auditSource.store, now, warn: options.log })
          options.log(`hub audit scores: wrote ${result.wrote} rows${result.failed.length === 0 ? '' : `, ${result.failed.length} repos failed`}`)
        }
        if (sourcedScores !== undefined) {
          const result = await measureSourcedScores({ repos: sourcedScores.repos(), billing: sourcedScores.billing, transcripts: sourcedScores.transcripts, evals: night.evals, evalRepos: sourcedScores.evalRepos(), slop: sourcedScores.slop, store: sourcedScores.store, now, warn: options.log })
          options.log(`hub audit sources: wrote ${result.wrote} rows${result.failed.length === 0 ? '' : `, ${result.failed.length} repos failed`}`)
        }
        // docketship#409: an audit whose score drifted three nights running gets its thread, within the launch limits.
        if (auditSource === undefined || launch === undefined) return
        const machine = launch.defaultMachine
        const drift = await launchDriftedAudits({
          repos: github.repos(),
          store: auditSource.store,
          ...(options.auditBands === undefined ? {} : { bands: options.auditBands }),
          now,
          rules: options.auditRules ?? (async () => null),
          hasLiveWork: async (repo, audit) => {
            const threads = (await link.list()).map(threadFactsOf)
            if (threads.some((thread) => thread.settledAt === null && thread.archivedAt === null && thread.deletedAt === null && isAuditBranch(thread.branch ?? '', audit, repo))) return true
            return (await github.snapshotRead.prs(repo)).some((pr) => pr.state === 'open' && isAuditBranch(pr.headRef, audit, repo))
          },
          load: () => {
            const reading = machineLoad(machine)
            const held = loadHoldOf(reading, storedLimits(machine, launch.config.maxThreads).maxLoad)
            return reading === null || held === null ? null : { one: reading.one, max: held.maxLoad }
          },
          launch: (plan: AuditLaunchPlan) => (app.service('api/rows') as unknown as { auditThread(plan: AuditLaunchPlan): Promise<{ threadId: string }> }).auditThread(plan),
          warn: options.log,
        })
        options.log(`hub audit launch: launched ${drift.launched.length}, skipped ${drift.skipped.length}`)
      },
    }),
    ...(options.nightlyEvals === undefined ? {} : { evals: options.nightlyEvals }),
    now: () => (options.now ?? Date.now)(),
    newId: randomUUID,
    warn: options.log,
  })
  const app = createHubApp({ ...(statusReview === undefined ? {} : { statusReview: { sync: () => statusReview.sync(), records: () => recurringRecordsOf(STATUS_REVIEW_RULE), record: async (record) => { await automationWriter().record(randomUUID(), record); await ledger.settle() } } }), ...(lessonAutoPromote === undefined ? {} : { lessonAutoPromote: true }), mergeLaneChecks: batchProgress.get, recurring: { entriesOf: (repo: string) => github.repoFile(repo)?.recurring ?? [], recordsOf: recurringRecordsOf }, ...(asks === undefined ? {} : { asks }), ...(scorecardDayRows === undefined ? {} : { scorecardDayRows }), ...(options.hubStore === undefined ? {} : { scorecardRows: (query: { sinceDay: string; repo?: string }) => options.hubStore?.scorecard.window(query) ?? [] }), ...(options.hubStore === undefined ? {} : { scorecardEvents: (query: { sinceDay: string; repo: string }) => options.hubStore?.scorecard.events(query) ?? [] }), ...(options.hubStore === undefined ? {} : { scorecardAuditEvents: (query: { sinceDay: string; repo: string }) => options.hubStore?.scorecard.auditEvents(query) ?? [] }), ...(options.now === undefined ? {} : { now: options.now }), liveWake, heal: { records: () => heal.all() }, frame, env, refresh, ...(bugs === undefined ? {} : { bugs }), ...(journal === undefined ? {} : { journal }), ...(options.presence === undefined ? {} : { presence: options.presence }), ...(options.log === undefined ? {} : { log: options.log }), ...(options.heap === undefined ? {} : { heap: options.heap }), ...(launch === undefined ? {} : { launch }), ...(githubWrites === undefined ? {} : { githubWrites }), token: options.token, version: options.version, ...(options.buildId === undefined ? {} : { buildId: options.buildId }), ...(options.allowCommands === true ? { budget: launch?.storyBudget ?? hubStoryBudget() } : {}), ...(options.hubStore === undefined ? {} : { lessons: options.hubStore.lessons }), stateStore: store, link, github, replay: { ledger: () => ledger.ledger() }, allowCommands: options.allowCommands === true, automation: automationWriter(), ...(options.corsOrigins === undefined ? {} : { corsOrigins: options.corsOrigins }), ...(options.t3Origins === undefined ? {} : { t3Origins: options.t3Origins }), ...(options.page === undefined ? {} : { page: options.page }), rows: readsIncremental ? { ...rows, incremental } : rows, settings: { readPrefs: () => readSharedPrefs(readOnlyView(options.store)), autostartLaunches: ledger.autostartLaunches, load: () => machineLoad(options.settings?.host ?? 'hub'), usage: () => frameSamples.latestUsage(), onModelSelectChange: () => frameSamples.refreshUsage(), connectedMachines: () => link.connected(), ...options.settings }, ...(runReadinessCheck === undefined ? {} : { readiness: { run: () => runReadinessCheck(readinessProbes), loop: startLoop } }), health: { registry: health, ...(options.storeProbe === undefined ? {} : { store: options.storeProbe, loop: startLoop }), relay, answerPass: () => answerPass?.stats() ?? { enabled: false, reason: options.answerPass === undefined ? 'hub config has no answerPass.command' : 'hub runs without --allow-commands or gh' }, ...(options.backfillIntervalMs === undefined ? {} : { backfillIntervalMs: options.backfillIntervalMs }), ...(options.environmentLabels === undefined ? {} : { environmentLabels: options.environmentLabels }) }, rowLog: (subject) => readSharedRowLog(readOnlyView(options.store), subject, options.log), ...(options.rowLogArchiveDir === undefined ? {} : { rowPath: rowPathReader(options.rowLogArchiveDir, options.log), rowFlow: rowFlowReader(options.rowLogArchiveDir, options.log) }) , allRowLog: (query) => readAllSharedRowLog(readOnlyView(options.store), { ...query, warn: options.log }) })
  const attemptRows = app.service('api/rows') as unknown as { abandonAttemptsOnBudgetStop(story: string): Promise<void> }
  const statusRowsService = app.service('api/rows') as unknown as { find(params: { query: object }): Promise<{ data: StatusReviewRow[] }> }
  statusRowsOf = async (repo) => (await statusRowsService.find({ query: { repo, $limit: 5000, $select: ['key', 'kind', 'state', 'presentation'] } })).data
  // docketship#370: epic #80's clear-day result, recorded by the hub on a busy day. It reads the page rows `GET /api/rows` serves, in process.
  const clearDay =
    options.clearDay === undefined || options.allowCommands !== true || options.gh === undefined
      ? undefined
      : createClearDay({
          repo: options.clearDay.repo,
          epic: options.clearDay.epic,
          gh: options.gh,
          rows: async (repo) => (await statusRowsService.find({ query: { repo, $limit: 5000, $select: ['key', 'kind', 'state', 'presentation', 'fixNote'] } })).data,
          now: () => new Date((options.now ?? Date.now)()),
          ...(options.buildId === undefined ? {} : { buildId: options.buildId }),
          holds: () => options.automationOwner?.holds('github') ?? Promise.resolve(false),
          warn: options.log,
        })
  const orderService = app.service('api/order') as unknown as { get(id: string): Promise<{ stories: Record<string, { state: string; note: string | null }> }> }
  readyNotesOf = async (repo) => Object.entries((await orderService.get(encodeURIComponent(repo))).stories).flatMap(([ref, story]) => (story.state === 'ready' ? [[ref.toLowerCase(), story.note] as [string, string | null]] : []))
  void statusReview?.sync().catch((error: unknown) => options.log(`hub status-review: not armed: ${errorMessage(error)}`))
  abandonAttempts = (story) => attemptRows.abandonAttemptsOnBudgetStop(story)
  // docketship#2259: the launch class runs here while the hub holds `automation:owner:launch`; with the lease not held its pass sends nothing. Every effect is a launch verb, so it needs the command verbs on.
  const rowsService = app.service('api/rows') as unknown as Record<string, (data: unknown, params: { recordId: string }) => Promise<unknown>>
  const callRow = (op: string, key: string, data: Record<string, unknown>, flags: Record<string, unknown> = {}): Promise<unknown> => {
    // Called as a method: a Feathers service method reads `this`.
    if (rowsService[op] === undefined) throw new Error(`the rows service has no ${op} verb`)
    // docketship#4212: an attempt subject has no row of its own. The launch rules name an attempt by its subject, and its relaunch is the verb of its story, which takes the attempt's index.
    const index = op === 'relaunch-attempt' ? attemptIndexOfSubject(key) : null
    if (index !== null) return rowsService[op]({ ...data, index }, { recordId: encodeURIComponent(storyOfSubject(key)), ...flags })
    return rowsService[op](data, { recordId: encodeURIComponent(key), ...flags })
  }
  statusReviewPress = async (prKey) => void (await callRow('review', prKey, { autostart: true }))
  statusReviewRetry = async (key) => void (await callRow('retry', key, { autostart: true }))
  if (options.allowCommands === true && options.automationOwner !== undefined) {
    const prComments = createPrCommentHook({
      holds: () => options.automationOwner?.holds('launch') ?? Promise.resolve(false),
      threadsOf: async (key) => (bind((await link.list()).map(threadFactsOf), ledger.ledger()).get(key) ?? []).filter((t) => t.archivedAt === null && t.deletedAt === null),
      // The row's Reply: the message carries the follow-up model pick, as an owner's press does.
      reply: (key, _threadId, text) => callRow('reply', key, { text }),
      launch: (key, text) => callRow('thread-on-this', key, { autostart: true, text }),
      now: options.now ?? Date.now,
      log: options.log ?? (() => undefined),
    })
    onPrComment = (comment) => prComments.onComment(comment)
    if (options.gh !== undefined) {
      const heldStoriesOf = async (repo: string): Promise<HeldStory[]> =>
        (await statusRowsOf(repo)).flatMap((row) => {
          const facts = row.state.facts
          if (row.kind !== 'story' || facts.kind !== 'held' || facts.why.code !== 'marker' || facts.why.at === undefined) return []
          const number = Number(row.key.slice(row.key.lastIndexOf('#') + 1))
          if (!Number.isInteger(number)) return []
          return [{ repo, number, since: facts.why.at, labels: github.snapshotRead.issue?.(repo, number)?.labels.map((label) => label.name) ?? [] }]
        })
      const reviewerReplies = createReviewerReplyHook({
        holds: () => options.automationOwner?.holds('launch') ?? Promise.resolve(false),
        gatesOf: (repo) => rows.policy?.().repos[repo.toLowerCase()]?.approvals ?? [],
        prsFor: async (reply) => {
          const open = (await github.snapshotRead.prs(reply.repo)).filter((pr) => pr.state === 'open')
          const closes = (pr: MirrorPr): number[] => {
            const listed: unknown = pr.ext?.closingIssues
            return Array.isArray(listed) ? listed.filter((n): n is number => typeof n === 'number') : closingIssuesFromBody(pr.body ?? '', reply.repo)
          }
          return open
            .filter((pr) => (reply.kind === 'issue-comment' ? closes(pr).includes(reply.number) : pr.number === reply.number))
            .map((pr) => ({ number: pr.number, labels: pr.labels.map((label) => label.name), closes: closes(pr) }))
        },
        writeLabels: reviewerLabelWriter(appWriter(options.gh)),
        threadsOf: async (key) => (bind((await link.list()).map(threadFactsOf), ledger.ledger()).get(key) ?? []).filter((t) => t.archivedAt === null && t.deletedAt === null),
        reply: (key, text) => callRow('reply', key, { text }),
        launch: (key, text) => callRow('answer-with-text', key, { text }),
        // docketship#424: an open story a status marker holds (its row reads `held` for a marker), dated by the marker's stamp.
        heldStoryOf: async (repo, number) => (await heldStoriesOf(repo)).find((held) => held.number === number) ?? null,
        heldStories: async () => (await Promise.all(github.repos().filter((repo) => (rows.policy?.().repos[repo.toLowerCase()]?.approvals ?? []).some((gate) => gate.reviewers.length > 0)).map(async (repo) => (await heldStoriesOf(repo)).filter((held) => (github.snapshotRead.issue?.(repo, held.number)?.updatedAt ?? '') > held.since)))).flat(),
        commentsOf: issueCommentsReader(appWriter(options.gh)),
        now: options.now ?? Date.now,
        log: options.log ?? (() => undefined),
      })
      onReviewerReply = (reply) => reviewerReplies.onReply(reply)
      // docketship#424: a gate reviewer's comment older than the 15-minute window (a hub that was down, or a hook that was not yet shipped) wakes its held story on the first pass after start and on each later pass.
      const backfill = (): void => void reviewerReplies.backfill()
      setTimeout(backfill, REVIEWER_BACKFILL_FIRST_MS).unref()
      setInterval(backfill, REVIEWER_BACKFILL_EVERY_MS).unref()
    }
  }
  // docketship#4620: read as the pulls `checks` route reads statuses, on the App installation token. A thread's `:token` is narrowed and has no `statuses: read`.
  const proofGh = github.readGh ?? options.gh
  const agentCheck = createAgentCheck({
    link,
    ...(proofGh === undefined ? {} : { commitStatuses: (repo: string, sha: string) => readCommitStatuses({ run: (args, opts) => proofGh.run(args, { timeoutMs: 30_000, ...opts }) }, repo, sha) }),
    warn: options.log,
    automation: automationWriter(),
    claims: writableSets(options.store, [], [], ['verify:*'], [], ['verify:*']),
    ...(options.gh === undefined ? {} : { buildLacks: buildLacksWith(options.gh, options.buildId, ownRepo), commentOnPr: createPostMergeGh(options.gh).comment }),
    newId: randomUUID,
    now: () => new Date((options.now ?? Date.now)()),
    ...(options.buildId === undefined ? {} : { buildId: options.buildId }),
    every: (ms, tick) => {
      const timer = setInterval(tick, ms)
      timer.unref()
      return () => clearInterval(timer)
    },
  })
  const launchRunner = options.allowCommands !== true || options.automationOwner === undefined || writes === undefined || launch === undefined || rowFeed === undefined ? undefined : createLaunchRunner({
    sources: {
      rowFeed,
      // docketship#3053: the Fix picks read one PR row's records from the incremental derive's automation index.
      automation: () => incremental?.automation(),
      github: async () => (await readGithubSnapshot(github, rows, new Date((options.now ?? Date.now)()))).github,
      threads: async () => (await link.list()).map(threadFactsOf),
      ledger: ledger.ledger,
      policy: rows.policy ?? (() => ({ repos: {} })),
      startQueue: ledger.startQueue,
      autostartRepos: ledger.autostartRepos,
      disabledRepos: ledger.disabledRepos,
      threadLimitPrefs: ledger.threadLimitPrefs,
      autostartLaunches: ledger.autostartLaunches,
      settle: () => ledger.settle(),
      version: () => [github.version(), link.version(), ledger.version(), JSON.stringify(rows.policy?.() ?? null)].join('|'),
    },
    holds: () => options.automationOwner?.holds('launch') ?? Promise.resolve(false),
    // A press the verb queued (the cap was full) answers a row with no `launch`; the runner does not count it as launched.
    launch: async (key, op, flags) => ({ queued: !(((await callRow(op, key, { autostart: true, ...(flags?.cleanup === undefined ? {} : { cleanup: flags.cleanup }), ...(flags?.text === undefined ? {} : { text: flags.text }) }, { ...(flags?.unsettled === undefined ? {} : { unsettled: flags.unsettled }), ...(flags?.instanceId === undefined ? {} : { instanceId: flags.instanceId }), ...(flags?.escalation === undefined ? {} : { escalation: flags.escalation }) })) as { launch?: unknown } | undefined)?.launch !== undefined) }),
    // docketship#3072: an autostart whose thread never appeared leaves a failed `start` attempt in the row's log, so the failure has a record beside the hub log.
    launchFailed: async (key, reason) => void (await writes?.recordAttempt(rowLogSubjectOf(key), { op: 'start', requestId: randomUUID(), actor: 'autostart', durationMs: 0, args: { autostart: true }, outcome: 'failed', httpStatus: 504, error: reason })),
    // docketship#2288: admission alone, so a rule writes the record that spends its try only for a press the verb accepts.
    // The body carries the same `text` the launch sends, so an `answer-with-text` admission validates the body it will launch with. A cleanup launch runs no admission, as the bridge's.
    admits: async (key, op, flags) => (op === 'cleanup' ? undefined : void (await callRow(op, key, { autostart: true, ...(flags?.text === undefined ? {} : { text: flags.text }) }, { ...(flags?.unsettled === undefined ? {} : { unsettled: flags.unsettled }), admitOnly: true }))),
    ...(lessonAutoPromote === undefined ? {} : {
      lessons: { ...lessonAutoPromote, launch: (plan: PromoteThreadPlan) => (app.service('api/rows') as unknown as { promoteThread(plan: PromoteThreadPlan): Promise<LaunchAnswer> }).promoteThread(plan) },
    }),
    stop: async (key) => void (await callRow('stop', key, {})),
    restore: async (key) => void (await callRow('restore', key, {})),
    automation: automationWriter(),
    dismissLaunch: (subject, threadId, at) => writes.dismissLaunch(subject, threadId, at),
    // docketship#5009: `superseded` and `cause-cleared` file or comment their `self-heal` story like a repair that goes through `heal.run`.
    escalate: (repair) => heal.escalate(repair),
    newId: randomUUID,
    ...(options.gh === undefined ? {} : {
      parkStory: async (story: string, question: ParkQuestion) => {
        const ref = /^story:(.+)#(\d+)$/.exec(story)
        if (ref?.[1] === undefined || ref[2] === undefined) throw new Error(`${story} is not a story key`)
        await parkIssue(options.gh!, ref[1], Number(ref[2]), question)
      },
      closeLooksDone: async (story: string, comment: string) => {
        const ref = /^story:(.+)#(\d+)$/.exec(story)
        if (ref?.[1] === undefined || ref[2] === undefined) throw new Error(`${story} is not a story key`)
        const writer = appWriter(options.gh!)
        await writer.run(['issue', 'comment', ref[2], '--repo', ref[1], '--body', comment], { repo: ref[1] })
        await closeIssue({ gh: writer }, { project: '', id: story, url: `https://github.com/${ref[1]}/issues/${ref[2]}` }, 'done')
      },
    }),
    // docketship#183: a looks-done question on a story filed after the commit its dry run ran at gets the answer that leaves the story open.
    ...(options.gh === undefined ? {} : {
      retractLooksDone: async (story: string) => {
        const ref = /^story:(.+)#(\d+)$/.exec(story)
        if (ref?.[1] === undefined || ref[2] === undefined) throw new Error(`${story} is not a story key`)
        await rewriteIssueBody(options.gh!, ref[1], Number(ref[2]), (body) => answerLooksDoneQuestions(body, '(b) Leave the story open: the story was filed after the commit the dry run read, so that evidence predates it.'))
      },
    }),
    // docketship#4678: a story parked with the post-merge question gets the first option as its answer once its fix thread has started.
    ...(options.gh === undefined ? {} : {
      answerPostMerge: async (story: string, sha: string, at: string) => {
        const ref = /^story:(.+)#(\d+)$/.exec(story)
        if (ref?.[1] === undefined || ref[2] === undefined) throw new Error(`${story} is not a story key`)
        await rewriteIssueBody(options.gh!, ref[1], Number(ref[2]), (body) => answerPostMergeQuestions(body, postMergeFixAnswer(at), sha))
      },
    }),
    ...(options.gh === undefined ? {} : { ciRerun: ciRerunWith(options.gh), prUpdate: prUpdateWith(options.gh), stuckWrites: stuckWritesWith(options.gh, appWriter(options.gh)) }),
    // docketship#3992: GitHub answers 204 for a collaborator and 404 for any other login; gh exits nonzero on the 404, so a rejection is the answer no.
    ...(options.gh === undefined ? {} : { collaboratorOf: async (repo: string, login: string) => (await options.gh?.run(['api', `repos/${repo}/collaborators/${encodeURIComponent(login)}`]).then(() => true, () => false)) === true }),
    ...(options.gh === undefined ? {} : { postMergeGh: createPostMergeGh(options.gh) }),
    probes: {
      instanceEnabled: (instance) => launch.config.providers.some((p) => p.instanceId === instance),
      projectResolves: () => link.connected().length > 0,
      // docketship#5307: a `t3-unreachable` failure retries only once the machine's agent reports that its T3 answers.
      t3Answers: (machine) => link.t3Answers(machine),
      // docketship#2315: the hub's build id for an `internal` failure, and the agent's answer on a `worktree` failure's path. The agent that served the failed launch is the default machine's.
      ...(options.buildId === undefined ? {} : { buildId: options.buildId }),
      worktreeClear: async (failed) => {
        if (!link.serves(launch.defaultMachine, 'worktree-clear')) return false
        return (await link.worktreeClearOn(launch.defaultMachine, failed)).worktreeClear === true
      },
      // docketship#3811, #5328: the agent's answer on which of one repo's red PR head branches have a worktree with uncommitted edits, in one `worktrees-dirty` command. An agent that serves only the older `worktree-dirty` is asked branch by branch; one that serves neither reads as no answer.
      worktreesDirty: async (probe) => {
        const machine = launch.defaultMachine
        if (link.serves(machine, 'worktrees-dirty')) return (await link.worktreesDirtyOn(machine, probe)).dirtyBranches ?? []
        if (!link.serves(machine, 'worktree-dirty')) return []
        const dirty: string[] = []
        for (const branch of probe.branches) if ((await link.worktreeDirtyOn(machine, { repo: probe.repo, branch })).worktreeDirty === true) dirty.push(branch)
        return dirty
      },
    },
    // docketship#2315: `modelSelect.overflow` from the shared store (the Settings override), else the config's.
    overflow: overflowNow,
    laneOf: (threadId) => {
      const sent = launch.sentModels?.get(threadId)
      return sent === undefined ? null : laneOfInstance(sent.instanceId)
    },
    instanceOf: (threadId) => launch.sentModels?.get(threadId)?.instanceId ?? null,
    claudeInstances: () => launch.config.providers.map((p) => p.instanceId).filter((id) => laneOfInstance(id) === 'claude'),
    ...(options.gh === undefined ? {} : {
      checks: {
        run: agentCheck.run,
        abort: agentCheck.abort,
        proven: agentCheck.proven,
        machineOf: () => (link.serves(launch.defaultMachine, 'check') ? launch.defaultMachine : undefined),
        statuses: async (repo: string, sha: string) => (await commitStatuses!(repo, sha)),
      },
    }),
    startNow: async (key) => void (await rowsService['start-now']?.({}, { recordId: encodeURIComponent(key) })),
    dropPress: async (key) => void (await writes.cancel(key)),
    effects: writes.effects,
    machine: launch.defaultMachine,
    load: () => machineLoad(launch.defaultMachine),
    usage: () => frameSamples.latestUsage(),
    limits: (base) => launchLimitsOf(base, launch.defaultMachine, launch.config.maxThreads),
    maxThreads: launch.config.maxThreads ?? DEFAULT_MAX_THREADS,
    now: () => new Date((options.now ?? Date.now)()),
    ...(options.automationTickMs === undefined ? {} : { tickMs: options.automationTickMs }),
    warn: options.log,
  })
  // docketship#2288: every launch-class rule runs here, so the class is built, and the lease can be taken, whenever the runner exists. A hub takes it only when `--automation-classes` names `launch`.
  if (launchRunner !== undefined) options.builtRunners?.add('launch')
  const server: Server = await app.listen(options.port, options.host ?? HUB_LOOPBACK_HOST)
  // With a host argument the socket binds after a lookup, so the address is not there until `listening`.
  if (!server.listening) await new Promise<void>((resolve, reject) => { server.once('listening', resolve); server.once('error', reject) })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('the hub has no TCP port')
  }
  const { port } = address
  // docketship#5214: every socket the listener accepted, upgraded ones included. `closeAllConnections` ends HTTP connections only; an agent link or live-events socket is upgraded, and the listener's close waits on it too.
  const accepted = new Set<Socket>()
  server.on('connection', (socket: Socket) => {
    accepted.add(socket)
    socket.once('close', () => accepted.delete(socket))
  })
  markListening()
  /**
   * STL-3: a relay delivery the mirror now holds may have changed a row, so the next derive's transitions list it as a candidate cause: under the issue (`<repo>#<issue>`), the PR (`pr:<repo>#<pr>`) and the repo.
   * It is noted after `applyDelivery` settles, so a derive that ran while the delivery was still being applied does not use the note up on a row the delivery had not reached.
   */
  /** STL-10b: who acted. `marker` reads the comment body a state patch carries (`commentBodyOf`); an event with no body in its patch reads false. */
  const actorOf = (delivery: Delivery): Cause['actor'] => {
    if (delivery.sender === undefined) return undefined
    return { login: delivery.sender.login, type: delivery.sender.type, marker: isMarkerComment(commentBodyOf(delivery)) }
  }
  const noteDeliveryCause = (delivery: Delivery): void => {
    try {
      const actor = actorOf(delivery)
      const cause: Cause = { kind: 'webhook', ref: delivery.id, at: new Date((options.now ?? Date.now)()).toISOString(), detail: delivery.event, ...(actor === undefined ? {} : { actor }) }
      rowLogWrites.noteCause({ repo: delivery.repo }, cause)
      if (delivery.issue !== undefined) rowLogWrites.noteCause({ subject: `${delivery.repo}#${delivery.issue}` }, cause)
      if (delivery.pr !== undefined) rowLogWrites.noteCause({ subject: `pr:${delivery.repo}#${delivery.pr}` }, cause)
    } catch (error) {
      options.log(`relay delivery ${delivery.id} not noted as a cause: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  /**
   * STL-6: a delivery that carries a completed check run writes one `ci` entry to the row log's archive, so the CI minutes of a story's states can be reported. The entry names the stories the PR closes as the hub store
   * holds them when the delivery has been applied, read from the PR's own edges (`storiesClosedBy`): one run completes 10 to 30 checks, so a whole-snapshot read per delivery would cost the hub that many mirror reads.
   * `closes` is [] when the PR names none, the store does not know the PR, or the hub has no hub store; the report cannot recover them later. It writes after `applyDelivery` settles, like `noteDeliveryCause`.
   */
  const archiveCheckOf = (delivery: Delivery): void => {
    const check = completedCheckOf(delivery)
    if (check === null) return
    const subject = check.pr === null ? `repo:${check.repo}` : prKeyOf(check.repo, check.pr)
    const hubStore = options.hubStore
    const closingStories = options.closingStories ?? (hubStore === undefined ? undefined : (repo: string, pr: number) => storiesClosedBy(hubStore, repo, pr))
    // STL-13: a check run on a commit several PRs share counts for the stories of every one of them, once per story.
    const closes = closingStories === undefined ? [] : storiesClosedByAny(closingStories, check.repo, check.prs)
    rowLogWrites.recordCheck(subject, { name: check.name, startedAt: check.startedAt, completedAt: check.completedAt, conclusion: check.conclusion, durationMs: check.durationMs, deliveryId: check.deliveryId, closes }, check.completedAt)
  }
  const disconnect = options.source?.connect(relayHealth.watch({
    connected: (repos) => {
      relayCovered = new Set(repos.map((repo) => repo.toLowerCase()))
      liveBus.wake()
      options.log(`relay covers ${repos.length} repos`)
    },
    delivery: (delivery: Delivery) => {
      github.applyDelivery({ type: 'delivery', ...delivery }).then(
        () => {
          noteDeliveryCause(delivery)
          // STL-12: the delivery is applied and noted, so the row log's observer derives now.
          liveBus.wake()
          try {
            archiveCheckOf(delivery)
          } catch (error) {
            options.log(`relay delivery ${delivery.id}: its check run is not archived: ${error instanceof Error ? error.message : String(error)}`)
          }
        },
        (error: unknown) => options.log(`relay delivery ${delivery.id} failed: ${error instanceof Error ? error.message : String(error)}`),
      )
    },
  }))
  // The mirror stays fresh by a periodic backfill of each allowlisted repo, through the per-repo read window, on the App installation token where one covers the repo and on the `gh` login elsewhere (docketship#5156); one log line per failed repo per pass, and one line per pass for every repo a signed-out `gh` login left unread.
  let stopped = false
  let passing = false
  const clock = options.now ?? Date.now
  /** #2632: when each repo was last tried (a failed read counts), so a failing repo waits out the staleness limit like a read one. */
  const tried = new Map<string, number>()
  const staleMs = options.backfillIntervalMs ?? DEFAULT_BACKFILL_INTERVAL_MS
  const backfillPass = async (): Promise<void> => {
    if (passing || stopped) return
    passing = true
    const started = clock()
    let read = 0
    let skipped = 0
    let failed = 0
    /** docketship#5156: repos whose read found the `gh` login signed out; the pass logs them in one line. */
    let signedOut = 0
    try {
      const off = new Set((options.rows?.disabledRepos ?? ledger.disabledRepos)().map((r) => r.toLowerCase()))
      for (const repo of repos()) {
        if (stopped) return
        // A repo switched off in Settings is not read until it is switched back on.
        if (off.has(repo.toLowerCase())) {
          skipped += 1
          continue
        }
        // #2632: a repo is read only past the staleness limit, one repo at a time with a wait between two reads; a webhook gap reads its own repo outside this pass.
        const newest = Math.max(github.readHealth(repo).readAt ?? 0, tried.get(repo) ?? 0)
        if (newest > 0 && clock() - newest < staleMs) {
          skipped += 1
          continue
        }
        tried.set(repo, clock())
        try {
          const done = await spacedRead(() => github.refreshRepo(repo))
          if (done.issues || done.prs) read += 1
          else skipped += 1
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          failed += 1
          if (error instanceof Unavailable && message === GH_SIGNED_OUT) signedOut += 1
          else options.log(`backfill ${repo}: failed (${message})`)
        }
      }
    } finally {
      passing = false
      if (signedOut > 0) options.log(`backfill pass: the gh login on the hub machine is not signed in; ${signedOut === 1 ? '1 repo' : `${signedOut} repos`} unread; run gh auth login there`)
      options.log(`backfill pass: read=${read} skipped=${skipped} failed=${failed} in ${clock() - started}ms`)
    }
  }
  liveInputs = createLiveInputsWatch({ viewer: rows.viewer, epicPrefixes: rows.epicPrefixes, repos: () => github.repos(), wake: () => liveBus.wake(), onError: (error) => options.log(`hub: the viewer or the epic prefixes were not read: ${error instanceof Error ? error.message : String(error)}`) })
  await liveInputs.check()
  ledger.start(options.ledgerPollMs ?? DEFAULT_LEDGER_POLL_MS)
  // docketship#2867: a hub that listened before its ledger read tries that read, and the stored repo policy files, again every STORE_RETRY_MS until the ledger has loaded; the ledger's own safety loop reads only every few minutes.
  let stopStoreRetry: (() => void) | undefined
  if (!ledger.loaded()) {
    stopStoreRetry = startLoop(async () => {
      await github.loadRepoFiles()
      await ledger.refresh()
      if (ledger.loaded()) stopStoreRetry?.()
    }, STORE_RETRY_MS)
  }
  const archiveJournal = async (): Promise<void> => {
    if (journal === undefined || stopped) return
    try {
      for (const { day, events } of await journal.archiveFinishedDays()) options.log(`hub: journal day ${day} archived (${events} events)`)
    } catch (error) {
      options.log(`hub: journal archive failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const stopBackfillLoop = startLoop(backfillPass, options.backfillCheckMs ?? DEFAULT_BACKFILL_CHECK_MS)
  const stopParkLoop = parkWaiting === undefined ? undefined : startLoop(() => parkWaiting?.pass(), options.parkCheckMs ?? DEFAULT_PARK_CHECK_MS)
  const stopClearDayLoop = clearDay === undefined ? undefined : startLoop(() => void clearDay.run(), options.clearDayCheckMs ?? DEFAULT_CLEAR_DAY_CHECK_MS)
  const stopPressLoop = pressPass === undefined ? undefined : startLoop(pressPass, options.pressPassMs ?? DEFAULT_PRESS_PASS_MS)
  void backfillPass()
  // docketship#2610 `hub-resource`: the hub samples its own process (one item, so principle 0 allows its timer). A listening hub is already up, so the first sample comes at a random offset inside one period.
  const resource = options.resource === undefined ? undefined : createHubResource({ ...options.resource, heal, log: options.log })
  resource?.start()
  const stopJournalLoop = journal === undefined ? undefined : startLoop(archiveJournal, options.journalArchiveIntervalMs ?? DEFAULT_JOURNAL_ARCHIVE_INTERVAL_MS)
  void archiveJournal()
  settleRunner?.start()
  void curator?.resume()
  budgetRunner?.start()
  githubRunner?.start()
  launchRunner?.start()
  messageRunner?.start()
  return {
    ...(launchRunner === undefined ? {} : { launchRunner }),
    ...(messageRunner === undefined ? {} : { messageRunner }),
    // A wildcard bind (`0.0.0.0`) answers on loopback too; any other `--host` is the one address the hub answers on.
    url: `http://${options.host === undefined || options.host === '0.0.0.0' ? HUB_LOOPBACK_HOST : options.host}:${port}`,
    host: address.address,
    port,
    async stop(onStep) {
      if (stopped) return
      stopped = true
      const step = (name: string): void => onStep?.(name)
      step('loops and runners')
      // docketship#4018: a read in flight (the startup backfill's paginated issue list) gets the grace period, then its child is killed. The timer is unref'd: it never holds an idle process open, and a live child does.
      setTimeout(() => halt.abort(), options.stopGraceMs ?? STOP_GRACE_MS).unref()
      stopBackfillLoop()
      stopUsageLoop?.()
      stopParkLoop?.()
      stopClearDayLoop?.()
      stopPressLoop?.()
      stopStoreRetry?.()
      stopJournalLoop?.()
      incremental?.stop()
      resource?.stop()
      settleRunner?.close()
      budgetRunner?.close()
      githubRunner?.close()
      launchRunner?.close()
      messageRunner?.close()
      ledger.stop()
      step('row log writes')
      await rowLogWrites.stop()
      offScorecard?.()
      scorecard?.stop()
      disconnect?.()
      // docketship#5214: the link and the listener close before the teardown hooks run, and every accepted socket ends now. An agent reconnects 500 ms after its link ends;
      // with the listener still open through the hooks, that reconnect was accepted, nothing ended it, and the listener's close waited on it until systemd killed the hub.
      step('agent link and listener')
      link.close()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
        for (const socket of accepted) socket.destroy()
      })
      step('app teardown')
      // Feathers' teardown closes the listener as well; it is closed already, and Node answers that second close with ERR_SERVER_NOT_RUNNING.
      await app.teardown().catch((error: unknown) => {
        if (!(error instanceof Error && 'code' in error && error.code === 'ERR_SERVER_NOT_RUNNING')) throw error
      })
      // docketship#5006: the links' disconnect writes finish while the stores are open.
      step('agent disconnect writes')
      await link.settled()
      step('relay lease release')
      await options.relayLease?.release().catch((error: unknown) => options.log(`relay owner lease release failed: ${error instanceof Error ? error.message : String(error)}`))
      step('state store close')
      await options.store.close()
      step('hub store close')
      options.hubStore?.close()
    },
  }
}
