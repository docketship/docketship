// Picker page rows (reqts/picker-page-rows.md, stage 1): turns the core rows the automation runtime derived, and the snapshots it read, into
// the `PageRow`s and `PageHealth` that the hub's `GET /api/rows` serves. The core row says what to show; the fields added here are display data the
// core does not hold (project, epic, dates, labels, thread link). Every one comes from the snapshots the core read, so the page needs no
// second source.
import type { ActionOp, EnvSnapshot, GithubSnapshot, IssueFacts, IssueRef, PolicySnapshot, PrSnapshot, RecommendationRead, Row, SourceProblem, SubjectKey, T3Snapshot, ThreadFacts, ThreadRecord } from '../../../../src/core/model.js'
import { fixNoteText } from '../../../contracts/src/fix-note-text.ts'
import { fixSkipNeedsPerson, PICKED_NOTE } from '../../../../src/core/fix-skip-note.js'
import { addresseeOf, forViewer, threadOwnerOf, withThreadOwner, type Viewer } from '../../../../src/core/addressee.js'
import type { ApprovalGate } from '../../../../src/core/approvals.js'
import { decisionFor } from '../../../../src/core/decision.js'
import { withDeployWait, type DeployWait } from '../../../../src/core/deploy-wait.js'
import { moveToNeedsYou } from '../../../../src/core/present.js'
import { withStaleChecker } from '../../../../src/core/decision.js'
import { withApprovedCards, type ApprovedCard } from '../../../../src/core/approved-cards.js'
import { withAskRewrite, type AskRewrite } from '../../../../src/core/ask-rewrite.js'
import { withRecommendationPick } from '../../../../src/core/recommendation-pick.js'
import { withCardReason, type CardReason } from '../../../../src/core/card-reason.js'
import { extractTargetOf, withCardExtract, type CardExtract, type ExtractTarget } from '../../../../src/core/card-extract.js'
import { secondPersonDecision } from '../../../../src/core/card-lint.js'
import { withInsight, type CardInsight } from '../../../../src/core/card-insight.js'
import { withServedNeeds, type LiveCardState } from '../../../../src/core/needs-served.js'
import { stripDocketshipMarkers } from '../../../../src/core/card-markers.js'
import { withAbsoluteCdDecision } from '../../../../src/core/owner-run.js'
import { fixWaitsOnStory, namingPersonStep, staleRedDaysOf, waitingOnBridge, waitingOnPr, waitingOnProcess, waitingOnStaleRed, waitingOnStory } from '../../../../src/core/red-card.js'
import { normalizeProject } from '../../../../src/config/project-path.js'
import { aboutOf, goalOf, refsOf } from './issue-body-summary.js'
import type { PageDown, PageEnvironment, PageHealth, PageRow, PageTier, PageUnreachable } from '../../../../src/core/page-rows-types.js'
import { ownerName } from '../../../../src/core/owner.js'

/** Display data the reader holds beside the core snapshots: label colors, issue bodies, and the review screenshot of a merged PR. */
export interface PageRowDetails {
  /** Hex color (no `#`) by label name for a repo; empty when the reader holds none. */
  labelColors(repo: string): Record<string, string>
  /** The body of an issue, or null when the reader does not hold it. */
  body(repo: string, number: number): string | null
  /** The last image in the body of the issue's merged PR, or null. */
  reviewScreenshotUrl(repo: string, number: number): string | null
  /** The ladder id of an issue (`E2-23`), or an epic's prefix; null when the repo has none. */
  ladderId(repo: string, number: number): string | null
  /** The short code (`MIRROR`) of the epic an issue belongs to, or of the epic itself; null when the issue has no epic. */
  epicCode(repo: string, number: number): string | null
}

/** The thread a row's work runs on (§3.2: the current thread, or the launch whose thread T3 has not listed yet); null for a row with no thread. */
export function currentThreadIdOf(row: Row): string | null {
  if (row.state.kind !== 'busy') return null
  const work = row.state.work
  if (work.kind === 'failed') return null
  return 'thread' in work ? work.thread.threadId : work.launch.threadId
}

/** The issue or PR number in a subject key; 0 for an `env` key. */
function numberOf(key: SubjectKey): number {
  const at = key.lastIndexOf('#')
  if (at < 0) return 0
  const n = Number(key.slice(at + 1))
  return Number.isInteger(n) ? n : 0
}

const minutesSince = (at: string, now: Date): number => Math.max(0, Math.floor((now.getTime() - Date.parse(at)) / 60_000))

/** The note a Running row carries (`producer/threads/transcripts.ts`'s wording): `in Bash for 7m` while the thread has a tool call open, else `active Nm ago`. */
function noteOf(row: Row, now: Date, threads: ReadonlyMap<string, ThreadFacts>): string | null {
  if (row.state.kind !== 'busy' || row.state.work.kind !== 'working') return null
  const tool = threads.get(row.state.work.thread.threadId)?.openTool
  if (tool !== undefined && tool !== null) return `in ${tool.name} for ${minutesSince(tool.since, now)}m`
  return `active ${minutesSince(row.state.work.lastActivityAt, now)}m ago`
}

/** What a row whose thread ended with `WAITING ON CHECKS`, `PERSON` or `UNTIL` waits for. MERGE and JAMES labels already carry their own words, so they add no note. */
function waitingOnOf(row: Row): string | null {
  if (row.state.kind !== 'busy' || row.state.work.kind !== 'ended') return null
  const { ending } = row.state.work
  if (ending.kind !== 'waiting-on' || ending.wait.kind === 'merge' || ending.wait.kind === 'james') return null
  return ending.text
}

/** `owner/repo#5` from `story:owner/repo#5`. */
const refOfKey = (key: SubjectKey): string => key.slice(key.indexOf(':') + 1)

/** `blocked_by` edges, then the refs a `blocked` marker lists (docketship#1943: the "Blocked on" label reads those), one entry per ref. */
function dependenciesOf(facts: IssueFacts): IssueRef[] {
  const seen = new Set<string>()
  const out: IssueRef[] = []
  for (const dep of [...facts.blockedBy, ...facts.markerRefs]) {
    const id = dep.ref.toLowerCase()
    if (seen.has(id)) continue
    seen.add(id)
    out.push(dep)
  }
  return out
}

/** The registry project path that tracks `repo`, without trailing slashes; `''` when none does. */
export function projectOfRepo(projects: ReadonlyArray<{ dir: string; repo: string }>, repo: string): string {
  const wanted = repo.toLowerCase()
  const found = projects.find((p) => p.repo.toLowerCase() === wanted)
  return found === undefined ? '' : normalizeProject(found.dir)
}

interface BuildPageRowsInput {
  rows: readonly Row[]
  /** docketship#4067: what the hub read from GitHub for each card's issue or PR (`createCardRefresh`). A closed or merged subject's card leaves needs-you; an open one is stamped `checkedAt`. */
  live?: ReadonlyMap<string, LiveCardState>
  /** docketship#4067: the red PRs whose failing check ran before its workflow changed on the base branch (`createStaleChecker`). Their cards offer Re-run checks first. */
  stale?: ReadonlyMap<string, { check: string; changedAt: string }>
  /** docketship#4481: the story rows a post-merge run waits on (`deployWaitsOf`, `withNoStepDeployWaits`). Each shows a deploy-wait card, with the step's Run box when there is a Run step. */
  deployWaits?: ReadonlyMap<string, DeployWait>
  /** docketship#4067: TypeSafe's answer for a thread's own ask (`createAskRewrite`). A card whose question is that ask shows the picked question. */
  askRewriteOf?: (ask: string) => AskRewrite | undefined
  /** docketship#61: TypeSafe's pick among a drafted card's options (`createRecommendationPick`). A card whose recommendation was drafted leads with the picked option. */
  recommendationPickOf?: (read: RecommendationRead) => string | undefined
  /** docketship#184: the card's changes, risk and after the same TypeSafe call answered (`createRecommendationPick`). A field the read did not keep stays unset. */
  cardInsightOf?: (read: RecommendationRead) => CardInsight | undefined
  /** docketship#200: Claude Haiku's reason and After this sentence for a read TypeSafe picked an option for (`createCardReason`). Absent or undefined: the card keeps TypeSafe's wording. */
  cardReasonOf?: (read: RecommendationRead) => CardReason | undefined
  /** docketship#225: Claude Haiku's typed card (a task, or 2 to 4 choices) for a card built from unstructured thread prose (`createCardExtract`). Absent or undefined: the card stays as it was. */
  cardExtractOf?: (target: ExtractTarget) => CardExtract | undefined
  /** docketship#182: called once per build with every card that carries a `recommendationRead`, before `withPicks` drops the read, so the pick service sees the cards to send. */
  onRecommendationReads?: (cards: PageRow[]) => void
  /** docketship#4067: the cards the owner approved (`needs-approved.json` beside the prefs file). A row a card names shows the card's words. */
  approvedCards?: readonly ApprovedCard[]
  github: GithubSnapshot
  /** The registry project path for a repo, `''` when none tracks it. */
  project: (repo: string) => string
  threadUrlFor: (threadId: string) => string | null
  threadMachineFor?: (threadId: string) => string | null
  launchEnvironmentFor?: (subject: SubjectKey) => string | null
  fixNoteFor?: (subject: SubjectKey) => string | null
  /** docketship#4841: the merge holds that stop a red PR row's escalated Fix relaunch, or null. */
  heldRelaunchFor?: (subject: SubjectKey) => string | null
  /** docketship#2610: the note `issue-stale` or `merge-stalled` left on a subject (`staleNoteOf`). */
  staleNoteFor?: (subject: SubjectKey) => string | null
  /** reqts/reviewer-nudge-72h.md: the ISO time of the `reviewer-nudge` comment the hub posted on a PR, or null. The page row's label then ends with `(reminder sent <date>)`. */
  reviewerNudgeAtFor?: (subject: SubjectKey) => string | null
  /** docketship#1362: false when the thread has no way to receive Reply, Settle or Stop (it is on another machine and no environment matches that machine's T3). Absent: every thread takes them. */
  threadReachable?: (threadId: string) => boolean
  /** The thread records published on a subject. Absent: none. */
  threadRecordsFor?: (subject: SubjectKey) => ThreadRecord[]
  /** Lowercase `owner/repo` of each repo whose reads lag. */
  laggingRepos: ReadonlySet<string>
  /** #1118: lowercase `owner/repo` to the error for each repo whose whole read keeps failing. Absent: none. */
  unreadableRepos?: ReadonlyMap<string, string>
  now: Date
  /** T3's threads, for the tool a working thread has open. */
  threads?: readonly ThreadFacts[]
  details?: PageRowDetails
  /** Build only the row with this key (the epic of a story still comes from all `rows`). */
  only?: SubjectKey
  /** TEAM-2 (#43): who is looking. A Needs-you row addressed to someone else moves to Waiting. Absent: every row stays as derived. */
  viewer?: Viewer
  /** Repo `approvals:` policy gates, so Needs-you rows waiting on an active gate address its reviewers. Absent: none. */
  approvalsOf?: (repo: string) => readonly ApprovalGate[] | undefined
  /** docketship#2873: the rows of the last build that took this object, with what each read. A row whose inputs are the same is handed out again; ignored with `only`. Absent: every row is built. */
  reuse?: PageRowReuse
}

/** docketship#2873: everything one page row reads. `assemblePageRow` reads nothing else, so a row whose inputs are the same as at the last build is that build's row. */
interface PageRowInputs {
  row: Row
  /** The issue and the PR held under the row's key; `viewedRow` reads both whatever the row's kind. */
  issue: IssueFacts | undefined
  pr: PrSnapshot | undefined
  /** Compared by value through `HeldPageRow.viewerKey`, since the viewer reader returns a new object on each read. */
  viewer: Viewer | undefined
  /** The repo's `approvals:` gates, read only when a viewer is set; compared by value through `HeldPageRow.approvalsKey`. */
  approvals: readonly ApprovalGate[] | undefined
  /** Closing issues of a PR row, read when a viewer and approvals are set; compared by value through `HeldPageRow.closingKey`. */
  closingIssues: readonly IssueFacts[]
  /** The thread records on the row's subject, read only when a viewer is set; compared by value through `HeldPageRow.recordsKey`. */
  threadRecords: readonly ThreadRecord[]
  /** Whether the row's thread takes Reply, Settle and Stop; undefined for a row with no thread or no reachability reader. */
  reachable: boolean | undefined
  project: string
  /** The epic ref's fields; `epicKey` null for no epic. */
  epicKey: SubjectKey | null
  epicTitle: string
  epicUrl: string
  epicLadderId: string | null
  body: string | null
  fixNote: string | null
  staleRedDays: number | null
  heldRelaunch: string | null
  staleNote: string | null
  /** reqts/reviewer-nudge-72h.md: when the hub's reminder comment went out; null when none did. */
  reviewerNudgeAt: string | null
  /** The repo's label colors (the details reader keeps one object per graph). */
  repoColors: Readonly<Record<string, string>>
  ladderId: string | null
  epicCode: string | null
  reviewScreenshotUrl: string | null
  threadUrl: string | null
  threadMachine: string | null
  threadNote: string | null
  threadStartedAt: string | null
  launchEnvironmentId: string | null
  lagging: boolean
  unreadable: string | null
}

/** A row the last build made, with its inputs. */
interface HeldPageRow {
  inputs: PageRowInputs
  viewerKey: string
  approvalsKey: string
  closingKey: string
  recordsKey: string
  row: PageRow
}

/** docketship#2873: what `buildPageRows` keeps between builds. `built` counts the rows the last build made rather than reused. */
export interface PageRowReuse {
  held: Map<SubjectKey, HeldPageRow>
  built: number
  /** Applied to each row a build makes before it is held and returned (the hub clones and freezes it). Absent: the row as made. */
  seal?: (row: PageRow) => PageRow
}

export const createPageRowReuse = (seal?: (row: PageRow) => PageRow): PageRowReuse => ({ held: new Map(), built: 0, ...(seal === undefined ? {} : { seal }) })

/** Every input but the two compared by value is the same value or object. A field added to `PageRowInputs` is compared here without a list to keep. */
function sameInputs(held: PageRowInputs, next: PageRowInputs): boolean {
  for (const key of Object.keys(next) as Array<keyof PageRowInputs>) {
    if (key === 'viewer' || key === 'approvals' || key === 'closingIssues' || key === 'threadRecords') continue
    if (held[key] !== next[key]) return false
  }
  return true
}

const NO_COLORS: Readonly<Record<string, string>> = Object.freeze({})

/** docketship#1362: the ops that send a command to the thread's own T3. */
const THREAD_COMMANDS: ReadonlySet<ActionOp> = new Set<ActionOp>(['reply', 'resolve-conflict', 'settle', 'stop'])

/** docketship#1362: a row whose thread this bridge cannot command lists none of Reply, Resolve conflict, Settle and Stop; a primary action that was one of them falls back to Open, or to none. */
function withoutThreadCommands(row: Row): Row {
  const { primary, actions, ...rest } = row.presentation
  const kept = actions.filter((a) => !THREAD_COMMANDS.has(a.op))
  const next = primary === undefined || kept.some((a) => a.op === primary) ? primary : kept.find((a) => a.op === 'open')?.op
  return { ...row, presentation: { ...rest, actions: kept, ...(next === undefined ? {} : { primary: next }) } }
}

function viewedRowOf(r: Row, issue: IssueFacts | undefined, pr: PrSnapshot | undefined, viewer: Viewer | undefined, approvals: readonly ApprovalGate[] | undefined, closingIssues: readonly IssueFacts[], records: readonly ThreadRecord[], reachable: boolean | undefined): Row {
  const addressed = viewer === undefined ? r : forViewer(r, addresseeOf(r, issue, pr, approvals, closingIssues), viewer)
  // TEAM-3 (#44): another person's published thread on this story or PR reads as a note, not as work this viewer can start.
  const threadOwner = viewer === undefined ? null : threadOwnerOf(r, records, viewer)
  const owned = threadOwner === null ? addressed : withThreadOwner(addressed, threadOwner)
  return currentThreadIdOf(r) !== null && reachable === false ? withoutThreadCommands(owned) : owned
}

/** The Fix thread's note when it ended asking the owner (`WAITING ON james`): `fixEndingNotes` writes it from the classified ending. A `WAITING ON merge` note moves the row to waiting (`waitingOnPr`). */
const FIX_WAITS_ON_JAMES = /^Fix ended WAITING ON james\b/i

/**
 * A red PR row whose Fix thread ended waiting on the owner keeps its Fix action, since the PR still has a red fact (`prFacts` reads red only for failing checks,
 * a stale status, a conflict or changes requested; a green PR held by the merge policy reads needs-review). The label says the Fix is waiting on the owner, so the row is not read as an unattended failure.
 */
function withFixWait(row: Row, fixNote: string | null, heldRelaunch: string | null): Row {
  if (fixNote === null || row.state.facts.kind !== 'red') return row
  // docketship#3208: a held-red row is already in `waiting`; `withHeldRedFix` words its label from the note, so the wait labels below do not apply.
  if (HELD_RED_FIX_RUNS.test(row.presentation.label)) return row
  // docketship#3214: a red row whose note says another PR must merge first leaves needs-you, labeled with what it waits on.
  // docketship#3224: a held-red row already sits in waiting; `withHeldRedFix` labels it `no Fix: <note>`, since `waitingOnPr` would carry the tail `Fix runs` into a row the scan skips.
  const waiting = HELD_RED_FIX_RUNS.test(row.presentation.label) ? null : waitingOnPr(row.presentation, row.state, fixNote)
  if (waiting !== null) return { ...row, presentation: waiting }
  // A Fix that waits on the closing story's decision or blocker leaves needs-you: the story's row asks the decision, and a Fix on this PR cannot clear it.
  const onStory = waitingOnStory(row.presentation, row.state, fixNote)
  if (onStory !== null) return { ...row, presentation: onStory }
  // docketship#3217: a Fix that waits only on the bridge's caps starts without the owner, so the row leaves needs-you too.
  const capped = waitingOnBridge(row.presentation, row.state, fixNote)
  if (capped !== null) return { ...row, presentation: capped }
  // reqts/fix-skips-process-checks.md: every failing check waits on a person, so the row names that reviewer and step instead of reading as a failed Fix.
  const onProcess = waitingOnProcess(row.presentation, row.state, fixNote)
  if (onProcess !== null) return { ...row, presentation: onProcess }
  const p = row.presentation
  const labeled = FIX_WAITS_ON_JAMES.test(fixNote) && p.label.startsWith('Red: ') ? { ...p, label: `Red, Fix waits on ${ownerName()}: ${p.label.slice('Red: '.length)}` } : namingPersonStep(p, fixNote)
  // The card reads the note: the question, why, and the options that unblock the row (the brief, the held-file facts and `noBrief` stay as `present` set them).
  if (labeled.section !== 'needs-you' || labeled.decision === undefined) return { ...row, presentation: labeled }
  const { question, why, options, pick, recommendation, recommendationDrafted } = decisionFor(row.state, labeled, { fixNote, ...(heldRelaunch === null ? {} : { heldRelaunch }) })
  // The earlier card's pick and recommendation go together (docketship#4841): a card with no pick keeps no recommendation for the old one.
  const { pick: _pick, recommendation: _recommendation, recommendationDrafted: _drafted, ...kept } = labeled.decision
  // The recommendation follows the new pick unless the thread's brief carries its own.
  const rec = kept.brief === undefined && recommendation !== undefined ? { recommendation, ...(recommendationDrafted === undefined ? {} : { recommendationDrafted }) } : {}
  return { ...row, presentation: { ...labeled, decision: { ...kept, question, why, options, ...(pick === undefined ? {} : { pick }), ...rec } } }
}

/** docketship#3204: the label `present()` gives a held PR row that went red after its merge ask; it cannot see the Fix scan, so it says the Fix runs. */
const HELD_RED_FIX_RUNS = /^(Red since the merge ask: .+); Fix runs$/

/**
 * docketship#3208: a held-red row says `Fix runs` only when the Fix scan picks it (no note, or {@link PICKED_NOTE}). A row the scan skips says `no Fix: <note>`; a skip only a person clears
 * (a blocking label, a spent launch cap, a Fix that ended waiting on the owner) returns the row to needs-you, since nothing else moves it.
 */
function withHeldRedFix(row: Row, fixNote: string | null): Row {
  const label = HELD_RED_FIX_RUNS.exec(row.presentation.label)
  if (label === null || fixNote === null || fixNote === PICKED_NOTE) return row
  const presentation = { ...row.presentation, label: `${label[1]}; no Fix: ${fixNoteText(fixNote)}` }
  // A skip on the closing story's decision or blocker stays in waiting: the story's own row carries that step.
  const needsPerson = (fixSkipNeedsPerson(fixNote) && !fixWaitsOnStory(fixNote)) || FIX_WAITS_ON_JAMES.test(fixNote)
  return { ...row, presentation: needsPerson ? moveToNeedsYou(row.state, presentation, 'fix', { fixNote }) : presentation }
}

/** Moves an idle red PR untouched for 7 or more days out of needs-you into waiting. */
function withStaleRed(row: Row, staleDays: number | null): Row {
  const moved = waitingOnStaleRed(row.presentation, row.state, staleDays)
  return moved === null ? row : { ...row, presentation: moved }
}

/** reqts/reviewer-nudge-72h.md: a PR row the hub reminded reads `<label> (reminder sent YYYY-MM-DD)`. The suffix follows the label, so `Waiting on <login>` still opens it. */
function withReviewerNudge(row: Row, remindedAt: string | null): Row {
  if (remindedAt === null || !Number.isFinite(Date.parse(remindedAt))) return row
  return { ...row, presentation: { ...row.presentation, label: `${row.presentation.label} (reminder sent ${new Date(remindedAt).toISOString().slice(0, 10)})` } }
}

/** The reader of one build: the lookups every row shares, then each row's inputs. */
function pageRowGatherer(input: BuildPageRowsInput): (r: Row) => PageRowInputs {
  const issues = new Map(input.github.issues.map((i) => [i.key, i]))
  const prs = new Map(input.github.prs.map((p) => [p.key, p]))
  const rowsByKey = new Map(input.rows.map((r) => [r.key, r]))
  const threads = new Map((input.threads ?? []).map((t) => [t.threadId, t]))
  const ladderIdOf = (repo: string, number: number): string | null => input.details?.ladderId(repo, number) ?? null
  const colorsByRepo = new Map<string, Readonly<Record<string, string>>>()
  const colorsOf = (repo: string): Readonly<Record<string, string>> => {
    let all = colorsByRepo.get(repo)
    if (all === undefined) {
      all = input.details?.labelColors(repo) ?? NO_COLORS
      colorsByRepo.set(repo, all)
    }
    return all
  }
  return (r) => {
    const issue = issues.get(r.key)
    const pr = prs.get(r.key)
    const facts = r.kind === 'story' || r.kind === 'epic' ? issue : undefined
    const threadId = currentThreadIdOf(r)
    const epicKey = facts?.epic ?? null
    const epicRow = epicKey === null ? undefined : rowsByKey.get(epicKey)
    const epicFacts = epicKey === null ? undefined : issues.get(epicKey)
    const epicNamed = epicRow ?? epicFacts
    return {
      row: r,
      issue,
      pr,
      viewer: input.viewer,
      approvals: input.viewer === undefined ? undefined : input.approvalsOf?.(r.repo),
      closingIssues: input.viewer === undefined || r.kind !== 'pr' || pr === undefined || pr.closes.length === 0 ? [] : pr.closes.flatMap((key) => { const found = issues.get(key); return found === undefined ? [] : [found] }),
      threadRecords: input.viewer === undefined ? [] : (input.threadRecordsFor?.(r.key) ?? []),
      reachable: threadId === null ? undefined : input.threadReachable?.(threadId),
      project: input.project(r.repo),
      epicKey: epicNamed === undefined ? null : epicKey,
      epicTitle: epicNamed?.title ?? '',
      epicUrl: epicNamed?.url ?? '',
      epicLadderId: epicNamed === undefined || epicFacts === undefined ? null : ladderIdOf(epicFacts.repo, epicFacts.number),
      body: facts === undefined ? null : (input.details?.body(facts.repo, facts.number) ?? null),
      fixNote: r.state.facts.kind === 'red' ? (input.fixNoteFor?.(r.key) ?? null) : null,
      staleRedDays: r.kind === 'pr' ? staleRedDaysOf(r.state, pr?.checksAt ?? pr?.createdAt, input.now.getTime()) : null,
      heldRelaunch: r.state.facts.kind === 'red' ? (input.heldRelaunchFor?.(r.key) ?? null) : null,
      staleNote: input.staleNoteFor?.(r.key) ?? null,
      reviewerNudgeAt: r.kind === 'pr' ? (input.reviewerNudgeAtFor?.(r.key) ?? null) : null,
      repoColors: colorsOf(r.repo),
      ladderId: facts === undefined ? null : ladderIdOf(facts.repo, facts.number),
      epicCode: facts === undefined ? null : (input.details?.epicCode(facts.repo, facts.number) ?? null),
      reviewScreenshotUrl: facts === undefined ? null : (input.details?.reviewScreenshotUrl(facts.repo, facts.number) ?? null),
      threadUrl: threadId === null ? null : input.threadUrlFor(threadId),
      threadMachine: threadId === null ? null : (input.threadMachineFor?.(threadId) ?? null),
      threadNote: noteOf(r, input.now, threads),
      threadStartedAt: threadId === null ? null : (threads.get(threadId)?.createdAt ?? null),
      launchEnvironmentId: input.launchEnvironmentFor?.(r.key) ?? null,
      lagging: input.laggingRepos.has(r.repo.toLowerCase()),
      unreadable: input.unreadableRepos?.get(r.repo.toLowerCase()) ?? null,
    }
  }
}

/** docketship#53: `{ refs }` for a PR body that names issues with "refs #N"; nothing when it names none. */
function refsFor(body: string, repo: string): { refs?: string[] } {
  const refs = refsOf(body, repo)
  return refs.length === 0 ? {} : { refs }
}

/** The page row of `i`, which it reads alone. */
function assemblePageRow(i: PageRowInputs): PageRow {
  const r = i.row
  const facts = r.kind === 'story' || r.kind === 'epic' ? i.issue : undefined
  const pr = r.kind === 'pr' ? i.pr : undefined
  const labels = [...(facts?.labels ?? pr?.labels ?? [])]
  const reason = facts?.marker?.status === 'blocked' || facts?.marker?.status === 'needs-input' ? facts.marker.reason : null
  const viewed = withReviewerNudge(withStaleRed(withHeldRedFix(withFixWait(viewedRowOf(r, i.issue, i.pr, i.viewer, i.approvals, i.closingIssues, i.threadRecords, i.reachable), i.fixNote, i.heldRelaunch), i.fixNote), i.staleRedDays), i.reviewerNudgeAt)
  const colors = i.repoColors
  return {
    ...viewed,
    ...(r.kind === 'story' || r.kind === 'epic' ? { rowKind: r.kind } : {}),
    project: i.project,
    number: numberOf(r.key),
    epic: i.epicKey === null ? null : { key: i.epicKey, title: i.epicTitle, url: i.epicUrl, ladderId: i.epicLadderId },
    blockedBy: facts === undefined ? [] : dependenciesOf(facts),
    filedAt: facts?.createdAt ?? pr?.createdAt ?? null,
    updatedAt: facts?.updatedAt ?? null,
    labels,
    labelColors: Object.fromEntries(labels.flatMap((name) => (colors[name] === undefined ? [] : [[name, colors[name]]]))),
    ladderId: i.ladderId,
    epicCode: i.epicCode,
    about: i.body === null ? null : aboutOf(i.body),
    goal: i.body === null ? null : goalOf(i.body),
    why: reason,
    reviewScreenshotUrl: i.reviewScreenshotUrl,
    closes: (pr?.closes ?? []).map(refOfKey),
    ...(pr === undefined || (pr.closes.length > 0) ? {} : refsFor(pr.body, r.repo)),
    waitingOn: waitingOnOf(r),
    fixNote: i.fixNote,
    ...(i.staleNote === null ? {} : { staleNote: i.staleNote }),
    threadUrl: i.threadUrl,
    threadMachine: i.threadMachine,
    threadNote: i.threadNote,
    threadStartedAt: i.threadStartedAt,
    launchEnvironmentId: i.launchEnvironmentId,
    lagging: i.lagging,
    unreadable: i.unreadable,
    questions: [...(facts?.questions ?? [])],
    children: [...(facts?.children ?? [])],
    headSha: pr?.headSha ?? null,
  }
}

/**
 * A `PageRow` for every non-hidden row, in the core's order. docketship#2873: with `reuse`, a row whose inputs (`PageRowInputs`) are the same as at the last build is that build's row object, so a
 * build after one thread changed makes one row; the hub rebuilt every row about once a second while threads ran.
 */
export function buildPageRows(input: BuildPageRowsInput): PageRow[] {
  const gather = pageRowGatherer(input)
  const listed = input.rows.filter((r) => !r.hidden && (input.only === undefined || r.key === input.only))
  const reuse = input.only === undefined ? input.reuse : undefined
  // docketship#3795: a card needs its sibling rows (a PR it names reads Red, an issue it names is closed), so the served check runs after the rows are built; a held row object is never changed.
  const siblings = input.rows.filter((r) => !r.hidden)
  if (reuse === undefined) return withAbsoluteCdRows(withPicks(withExtracts(withServedNeeds(withApproved(withAsks(withStale(withDeployWaits(listed.map((r) => assemblePageRow(gather(r))), input.deployWaits), input.stale), input.askRewriteOf), input.approvedCards), siblings, input.live), input.cardExtractOf), input.recommendationPickOf, input.cardInsightOf, input.onRecommendationReads, input.cardReasonOf))
  const viewerKey = JSON.stringify(input.viewer ?? null)
  const next = new Map<SubjectKey, HeldPageRow>()
  let built = 0
  const out = listed.map((r) => {
    const inputs = gather(r)
    const approvalsKey = inputs.viewer === undefined || inputs.approvals === undefined || inputs.approvals.length === 0 ? '' : JSON.stringify(inputs.approvals)
    const closingKey = inputs.closingIssues.length === 0 ? '' : inputs.closingIssues.map((ci) => `${ci.key}:${ci.labels.join(',')}`).join('|')
    const recordsKey = inputs.viewer === undefined ? '' : JSON.stringify(inputs.threadRecords)
    const held = reuse.held.get(r.key)
    if (held !== undefined && held.viewerKey === viewerKey && held.approvalsKey === approvalsKey && held.closingKey === closingKey && held.recordsKey === recordsKey && sameInputs(held.inputs, inputs)) {
      // docketship#3273: the held entry takes this build's inputs. They equal the held ones by value, but a string in them (the issue body above all) can be a new copy of the same text, and the
      // held inputs would keep the first copy alive beside the graph's current one.
      next.set(r.key, { ...held, inputs })
      return held.row
    }
    built += 1
    const made = assemblePageRow(inputs)
    const row = reuse.seal === undefined ? made : reuse.seal(made)
    next.set(r.key, { inputs, viewerKey, approvalsKey, closingKey, recordsKey, row })
    return row
  })
  reuse.held = next
  reuse.built = built
  return withAbsoluteCdRows(withPicks(withExtracts(withServedNeeds(withApproved(withAsks(withStale(withDeployWaits(out, input.deployWaits), input.stale), input.askRewriteOf), input.approvedCards), siblings, input.live), input.cardExtractOf), input.recommendationPickOf, input.cardInsightOf, input.onRecommendationReads, input.cardReasonOf))
}

/**
 * Ensures every Hands-on command block carries a full-path `cd` resolved against the row's local checkout directory (`row.project`), and that no `<!-- docketship:... -->` comment
 * reaches the card's label or its owner run (docketship#419).
 */
function withAbsoluteCdRows(rows: PageRow[]): PageRow[] {
  return rows.map((row) => {
    const label = stripDocketshipMarkers(row.presentation.label)
    const decision = row.presentation.decision
    const next = decision === undefined ? undefined : withAbsoluteCdDecision(decision, row.project)
    if (label === row.presentation.label && (decision === undefined || next === decision)) return row
    return { ...row, presentation: { ...row.presentation, label, ...(next === undefined ? {} : { decision: next }) } }
  })
}

/** docketship#4067: a row an approved card names shows the card's words; a row it folds or clears leaves needs-you. */
function withApproved(rows: PageRow[], cards: readonly ApprovedCard[] | undefined): PageRow[] {
  return cards === undefined || cards.length === 0 ? rows : withApprovedCards(rows, cards)
}

/** docketship#4067: a card whose question is the thread's own ask shows the question TypeSafe picked. A row with no answer stays the object it was. */
function withAsks(rows: PageRow[], answer: BuildPageRowsInput['askRewriteOf']): PageRow[] {
  if (answer === undefined) return rows
  return rows.map((row) => {
    const decision = row.presentation.decision
    const rewrite = decision?.threadAsk === undefined || row.presentation.section !== 'needs-you' ? undefined : answer(decision.threadAsk)
    return decision === undefined || rewrite === undefined ? row : { ...row, presentation: { ...row.presentation, decision: withAskRewrite(decision, rewrite) } }
  })
}

/**
 * docketship#225: a card built from unstructured thread prose shows the typed card Claude Haiku read from it: a task with a Done button, or 2 to 4 choices with a drafted recommendation.
 * `withCardExtract` drops the model read of a card it laid choices or a task over, so `withPicks` asks TypeSafe nothing for it. A row with no kept card, or whose card broke the contract or lint, stays the object it was.
 */
function withExtracts(rows: PageRow[], extractOf: BuildPageRowsInput['cardExtractOf']): PageRow[] {
  if (extractOf === undefined) return rows
  return rows.map((row) => {
    const target = extractTargetOf(row)
    const extract = target === undefined ? undefined : extractOf(target)
    return extract === undefined ? row : withCardExtract(row, extract)
  })
}

/**
 * docketship#61 / #182: a card whose thread and brief wrote no recommendation shows the option TypeSafe picked from the card's question, the thread's last message and the PR body, with the option's outcome as its reason. A card with no pick shows no recommendation.
 * Every card drops `recommendationRead` here (the texts the pick read), so the served rows never carry them. A row with no read stays the object it was.
 */
function withPicks(rows: PageRow[], pickOf: BuildPageRowsInput['recommendationPickOf'], insightOf: BuildPageRowsInput['cardInsightOf'], onReads?: BuildPageRowsInput['onRecommendationReads'], reasonOf?: BuildPageRowsInput['cardReasonOf']): PageRow[] {
  onReads?.(rows.filter((row) => row.presentation.decision?.recommendationRead !== undefined))
  return rows.map((row) => {
    const decision = row.presentation.decision
    if (decision?.recommendationRead === undefined) return row
    const read = decision.recommendationRead
    // docketship#184: the insight the same call answered lays over the card; the diff stat a PR card already carries stays when the read kept no `changes`.
    // docketship#200: Claude's reason and After this sentence lay over the picked card last, so they win over TypeSafe's wording and its After this candidate.
    const op = pickOf?.(read)
    // docketship#220: the insight and the reason lay over the card after `decisionFor` wrote it as you, and TypeSafe's wording can name the owner in the third person, so the whole card is written as you again.
    return { ...row, presentation: { ...row.presentation, decision: secondPersonDecision(withCardReason(withInsight(withRecommendationPick(decision, op), afterOfPick(insightOf?.(read), read, op, decision)), read, op, reasonOf?.(read))) } }
  })
}

/**
 * docketship#209: TypeSafe answers After this from every option, so a pick on one option can sit beside the After this of another (`After Start review: ...` under `Claude recommends: Merge`).
 * With a pick (or the card's own deterministic `decision.pick`, docketship#284), an After this that names a different option, or says the PR merges when the pick is not Merge, gives way to the picked option's own outcome. Claude's sentence still lays over it afterwards.
 */
function afterOfPick<T extends { after?: string }>(insight: T | undefined, read: RecommendationRead, op: string | undefined, decision?: NonNullable<PageRow['presentation']['decision']>): T | undefined {
  const effectiveOp = op ?? decision?.pick
  const picked = effectiveOp === undefined ? undefined : (read.options.find((o) => o.op === effectiveOp) ?? decision?.options.find((o) => o.op === effectiveOp))
  if (insight?.after === undefined || picked === undefined) return insight
  const names = insight.after.startsWith(`After ${picked.label}:`)
  const merges = effectiveOp !== 'merge' && insight.after.startsWith('The PR merges')
  const another = insight.after.startsWith('After ') && !names
  if (names || !(another || merges)) return insight
  const outcome = picked.outcome.replace(/[.\s]+$/, '')
  // docketship#278: a picked option with no outcome has nothing to say after the colon, so the card keeps no After this.
  if (outcome === '') {
    const { after: _dropped, ...rest } = insight
    return rest as T
  }
  return { ...insight, after: `After ${picked.label}: ${outcome}.` }
}

/** docketship#4481: a story row a post-merge run waits on shows the deploy-wait card. A row with no wait stays the object it was. */
function withDeployWaits(rows: PageRow[], waits: BuildPageRowsInput['deployWaits']): PageRow[] {
  if (waits === undefined || waits.size === 0) return rows
  return rows.map((row) => {
    const wait = waits.get(row.key)
    if (wait === undefined) return row
    const next = withDeployWait(row, wait)
    return next === row ? row : { ...row, ...next }
  })
}

/** docketship#4067: a red PR card the hub found stale offers Re-run checks first. A row that is not one stays the object it was. */
function withStale(rows: PageRow[], stale: BuildPageRowsInput['stale']): PageRow[] {
  if (stale === undefined || stale.size === 0) return rows
  return rows.map((row) => {
    const found = stale.get(row.key)
    const decision = row.presentation.decision
    if (found === undefined || decision === undefined || row.presentation.section !== 'needs-you' || row.state.facts.kind !== 'red') return row
    const offered = row.presentation.actions.some((a) => a.op === 'rerun-checks' && a.disabled === undefined)
    const next = withStaleChecker(decision, found, row.number, offered)
    return next === decision ? row : { ...row, presentation: { ...row.presentation, decision: next } }
  })
}

export interface BuildPageHealthInput {
  github: GithubSnapshot
  t3: T3Snapshot
  githubProblem: SourceProblem | null
  asOf: Date
  project: (repo: string) => string
  tier: Record<string, PageTier>
  buildError: string | null
  unreachable?: PageUnreachable[]
  environmentLabels?: Record<string, string>
  down?: PageDown[]
  /** The policy the derive read; absent in a fixture that holds none. */
  policy?: PolicySnapshot
}

/** #816: the auto_merge repos with no PR in the derive. Auto-merge acts on PR rows, so a repo listed here cannot auto-merge. */
function autoMergeReposWithoutPrs(github: GithubSnapshot, githubProblem: SourceProblem | null, policy: PolicySnapshot | undefined): string[] {
  if (policy === undefined || githubProblem !== null || github.problem !== null) return []
  const withPrs = new Set(github.prs.map((pr) => pr.repo.toLowerCase()))
  return Object.entries(policy.repos)
    .filter(([repo, p]) => p.autoMerge && !withPrs.has(repo.toLowerCase()))
    .map(([repo]) => repo)
    .sort()
}

export function buildPageHealth(input: BuildPageHealthInput): PageHealth {
  const environments = input.github.envs.map((e: EnvSnapshot): PageEnvironment => ({ ...e, project: input.project(e.repo) }))
  return {
    github: input.githubProblem ?? input.github.problem,
    t3: input.t3.problem === null ? [] : [input.t3.problem],
    asOf: input.asOf.toISOString(),
    environments,
    unreachable: input.unreachable ?? [],
    environmentLabels: input.environmentLabels ?? {},
    down: input.down ?? [],
    tier: input.tier,
    buildError: input.buildError,
    autoMergeNoPrRows: autoMergeReposWithoutPrs(input.github, input.githubProblem, input.policy),
    relay: null,
    store: null,
  }
}
