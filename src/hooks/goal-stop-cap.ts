// Stop hook that ends a /goal rejection loop on a parked story (claude-conductor#584, decided in #488; ported in docketship#587).
// A thread whose story is `blocked` or `needs-input` (formerly `needs-review`) can be refused by the harness's /goal Stop hook
// indefinitely: every one-line reply is another stop attempt. On the third consecutive Stop (two goal rejections with no tool call
// between them), this hook reads the story's status (its `docketship:status` comment, else the body's legacy marker) from its GitHub issue and, when the marker is parked, prints
// `{"continue": false}`, which the harness applies over any other hook's `decision: block`. An `active` story is capped only when the thread
// ends on the settle banner or a `WAITING ON JAMES:` line (docketship#1080); those endings need no issue read.
// docketship#1073: every Stop also posts one turn for the story to the hub (`POST /api/limits/budget:turn`, docketship#2363); with no hub configured it counts no turn (docketship#4012);
// when the hub answers `stop: true` the story's budget is spent, it has parked the story, and the hook prints `{"continue": false}` whatever the marker reads.
// A thread that ends on a `WAITING ON...` line after arming a wake (watch_pull_request / t3_background_wait) after its last push is
// allowed on the first rejection: the wake, not another turn, resumes the work (docketship#887). The marker rule is unchanged.
// Unchanged state: when the checked state (issue state and newest comment, story marker, linked PR head SHA and check results) hashes the same as at
// this thread's previous Stop, and a goal rejection already happened with no tool call since, the stop is allowed; re-prompting a thread with nothing new to act on only costs a model turn.
// Any read or fetch error leaves the stop to the other hooks (no output).
// Run as `docketship hook goal-stop-cap`; hooks/goal-stop-cap.sh is the shim ~/.claude/hooks links to.
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import { hubTurnRecorder, type TurnVerdict } from '../budget/story-budget.js'
import { DEFAULT_STATE_DIR } from '../config/config.js'
import { hubTargetOf } from '../config/env-file.js'
import { ports } from '../ports/index.js'
import { storyMarkerOf } from '../producer/common/status-comment.js'
import {
  findCurrentTurn,
  parseTranscriptEntries,
  readTranscriptTail,
  type StopHookInput,
  type TranscriptEntry,
} from './stop-transcript.js'

import { ISSUE_URL_SHAPES } from '../github-writes/issue-ref.js'
import { runsGitPush } from '../core/done-when-items.js'
import { ownerName } from '../core/owner.js'
import { REJECTION_CAP } from '../core/provider-guard.js'

// storyMarkerOf collapses a legacy `needs-review` marker to `needs-input` (INBOX-4), so two collapsed values cover all three written names.
const PARKED_STATUSES = new Set(['blocked', 'needs-input'])
const ISSUE_URL_RE = ISSUE_URL_SHAPES['github-in-text']
// A goal condition often names its story as `owner/repo#N` with no URL (docketship#969 ran 10 rejections on that shape).
const ISSUE_SHORTHAND_RE = /(?<![\w./-])([\w.-]+)\/([\w.-]+)#(\d+)\b/
// The picker's start prompt names the story's issue with this phrase; a Done-when line above it may cite other issues.
const RECORD_URL_RE = new RegExp(`this story's record:\\s*${ISSUE_URL_RE.source}`)
const FEEDBACK_PREFIX = 'Stop hook feedback'

export interface IssueRef {
  owner: string
  repo: string
  number: number
}

/** The last checked-state fingerprint per thread, kept between hook runs (each Stop is a fresh process). */
export interface FingerprintStore {
  readFingerprint(key: string): string | undefined
  writeFingerprint(key: string, value: string): void
}

export interface UnchangedStateDeps {
  /** The text of the state the goal's story is judged on; hashed, never parsed. */
  readState(ref: IssueRef): string
  store: FingerprintStore
}

export type CapDecision = { stop: false } | { stop: true; reason: string }

function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((b: { type?: string; text?: unknown }) => (b.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('')
}

function isStopFeedback(entry: TranscriptEntry): boolean {
  return entry.type === 'user' && entry.isMeta === true && contentText(entry.message?.content).startsWith(FEEDBACK_PREFIX)
}

function hasToolUse(entry: TranscriptEntry): boolean {
  const content = entry.message?.content
  return entry.type === 'assistant' && Array.isArray(content) && content.some((b) => b.type === 'tool_use')
}

const WAKE_TOOL_RE = /(?:^|__)(?:watch_pull_request|t3_background_wait)$/

function toolUses(entry: TranscriptEntry): Array<{ name?: unknown; input?: unknown }> {
  const content = entry.message?.content
  if (entry.type !== 'assistant' || !Array.isArray(content)) return []
  return content.filter((b) => b.type === 'tool_use') as Array<{ name?: unknown; input?: unknown }>
}

/** The last non-empty line of the last assistant text starts with `WAITING ON`. */
function endsWithWaitingLine(entries: TranscriptEntry[]): boolean {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]
    if (entry === undefined || entry.type !== 'assistant') continue
    const text = contentText(entry.message?.content).trim()
    if (!text) continue
    const lines = text.split('\n').filter((l) => l.trim() !== '')
    return /^WAITING ON\b/.test((lines[lines.length - 1] ?? '').trim())
  }
  return false
}

const SETTLE_BANNER = 'YOU CAN SETTLE THIS ISSUE NOW.'

/** #1080: the last assistant text ends on the settle banner (rule lines around it allowed) or on a `WAITING ON JAMES:` line. */
function endsOnJamesEnding(entries: TranscriptEntry[]): boolean {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]
    if (entry === undefined || entry.type !== 'assistant') continue
    const lines = contentText(entry.message?.content)
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '' && !/^_+$/.test(l))
    if (lines.length === 0) continue
    const last = lines[lines.length - 1] as string
    return last === SETTLE_BANNER || /^WAITING ON (?:OWNER|JAMES):/.test(last)
  }
  return false
}

/** A wake tool call after the last `git push` Bash call; any wake call when the turn holds no push. */
function hasWakeAfterLastPush(turn: TranscriptEntry[]): boolean {
  let wakeSincePush = false
  for (const entry of turn) {
    for (const use of toolUses(entry)) {
      const command = (use.input as { command?: unknown } | undefined)?.command
      if (use.name === 'Bash' && typeof command === 'string' && runsGitPush(command)) wakeSincePush = false
      else if (typeof use.name === 'string' && WAKE_TOOL_RE.test(use.name)) wakeSincePush = true
    }
  }
  return wakeSincePush
}

/** Stop-hook rejections in the current turn since the thread's last tool call. */
export function trailingStopRejections(entries: TranscriptEntry[]): number {
  const turn = findCurrentTurn(entries)
  let count = 0
  for (let i = turn.length - 1; i >= 0; i--) {
    const entry = turn[i]
    if (entry === undefined) continue
    if (hasToolUse(entry)) break
    if (isStopFeedback(entry)) count++
  }
  return count
}

/**
 * The story issue named in the latest /goal condition (a `goal_status` attachment, else a rejection's text): the
 * `this story's record:` URL, else the only issue named (URL or `owner/repo#N`). A condition that names several issues and no record URL
 * returns null, so the cap never reads the wrong story.
 */
export function goalIssueRef(entries: TranscriptEntry[]): IssueRef | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]
    if (entry === undefined) continue
    const attachment = entry.attachment as { type?: string; condition?: unknown } | undefined
    const text =
      attachment?.type === 'goal_status' && typeof attachment.condition === 'string'
        ? attachment.condition
        : isStopFeedback(entry)
          ? contentText(entry.message?.content)
          : ''
    const record = RECORD_URL_RE.exec(text)
    if (record) return { owner: record[1] as string, repo: record[2] as string, number: Number(record[3]) }
    const refs = new Map<string, IssueRef>()
    for (const re of [ISSUE_URL_RE, ISSUE_SHORTHAND_RE]) {
      for (const m of text.matchAll(new RegExp(re.source, 'g'))) {
        refs.set(`${m[1]}/${m[2]}#${m[3]}`.toLowerCase(), { owner: m[1] as string, repo: m[2] as string, number: Number(m[3]) })
      }
    }
    if (refs.size > 1) return null
    const only = refs.values().next().value
    if (only) return only
  }
  // The goal names no issue: the picker's start prompt still carries the record URL.
  for (const entry of entries) {
    if (entry.type !== 'user' || entry.isMeta === true) continue
    const record = RECORD_URL_RE.exec(contentText(entry.message?.content))
    if (record) return { owner: record[1] as string, repo: record[2] as string, number: Number(record[3]) }
  }
  return null
}

/** An issue as the cap reads it: the body, and its comments in posting order (#897: the story status is the newest `docketship:status` comment). */
export interface IssueText {
  body: string
  comments: string[]
}

function fetchIssue(ref: IssueRef): IssueText {
  const ghBin = ports().env.get('DOCKETSHIP_GH_BIN')
  const run = (args: string[]): string => (ghBin ? ports().env.runSync(ghBin, args, { timeoutMs: 6000 }) : ports().github.runSync(args, { timeoutMs: 6000 })).stdout
  const endpoint = `repos/${ref.owner}/${ref.repo}/issues/${ref.number}`
  // `@json` puts each comment on one line, whatever line breaks the comment holds.
  const comments = run(['api', '--paginate', `${endpoint}/comments`, '--jq', '.[] | .body | @json'])
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => String(JSON.parse(line)))
  return { body: run(['api', endpoint, '--jq', '.body']), comments }
}

/** Records this Stop's state fingerprint and reports whether it equals the previous Stop's while a goal rejection stands. A read or store error counts as changed. */
function sameStateAsLastStop(input: StopHookInput, entries: TranscriptEntry[], rejections: number, deps: UnchangedStateDeps): boolean {
  const ref = goalIssueRef(entries)
  if (!ref) return false
  const key = typeof input.session_id === 'string' && input.session_id !== '' ? input.session_id : input.transcript_path
  if (!key) return false
  try {
    const fingerprint = createHash('sha1').update(deps.readState(ref)).digest('hex').slice(0, 12)
    const previous = deps.store.readFingerprint(key)
    deps.store.writeFingerprint(key, fingerprint)
    return rejections >= 1 && previous === fingerprint
  } catch {
    return false
  }
}

// One GraphQL read replaces the 3 REST calls plus one check-runs call per PR (#1388). Open PRs come newest first, as the REST list did.
const GOAL_STATE_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) { state stateReason body comments(last: 1) { totalCount nodes { databaseId updatedAt } } }
    pullRequests(states: OPEN, first: 50, orderBy: {field: CREATED_AT, direction: DESC}) {
      nodes { number body headRefOid commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes { ... on CheckRun { name status conclusion } } } } } } } }
    }
  }
}`

/**
 * The text the unchanged-state check hashes: the issue's state, body, comment count and newest comment, then each open PR whose body names the issue with its head SHA and
 * check-run conclusions, all from one `gh api graphql` call. Any gh failure throws, and the caller treats that as changed.
 */
export function fetchGoalState(ref: IssueRef): string {
  const ghBin = ports().env.get('DOCKETSHIP_GH_BIN')
  const run = (args: string[]): string => (ghBin ? ports().env.runSync(ghBin, args, { timeoutMs: 6000 }) : ports().github.runSync(args, { timeoutMs: 6000 })).stdout
  // The filter is a jq string literal, where `\b` is a backspace; the regex word boundary needs `\\b` there.
  const pattern = `#${ref.number}\\\\b`
  const filter =
    '.data.repository as $r | ' +
    '([$r.issue.state, $r.issue.stateReason, $r.issue.body, $r.issue.comments.totalCount, ($r.issue.comments.nodes[0] | [.databaseId, .updatedAt])] | @json), ' +
    `($r.pullRequests.nodes[] | select((.body // "") | test("${pattern}")) | ` +
    '"\\(.number) \\(.headRefOid) " + ([.commits.nodes[0].commit.statusCheckRollup.contexts.nodes[]? | select(.name != null) | "\\(.name):\\(.status):\\(.conclusion)"] | sort | join(",")))'
  return run(['api', 'graphql', '-f', `query=${GOAL_STATE_QUERY}`, '-f', `owner=${ref.owner}`, '-f', `repo=${ref.repo}`, '-F', `number=${ref.number}`, '--jq', filter]).trimEnd()
}

/** One file per thread under the state directory, named by a hash of the thread key. */
function fileFingerprintStore(dir: string = join(DEFAULT_STATE_DIR, 'goal-stop-fingerprints')): FingerprintStore {
  const path = (key: string): string => join(dir, `${createHash('sha1').update(key).digest('hex').slice(0, 16)}.txt`)
  return {
    readFingerprint: (key) => {
      try {
        return fs.readFileSync(path(key), 'utf8').trim()
      } catch {
        return undefined
      }
    },
    writeFingerprint: (key, value) => {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path(key), value)
    },
  }
}

/**
 * Pure, injectable evaluation. The issue is fetched only once the rejection count reaches the cap, so an ordinary
 * stop costs one transcript tail read and no network call.
 */
export function evaluateGoalStop(
  input: StopHookInput,
  readFile: (path: string) => string = readTranscriptTail,
  readIssue: (ref: IssueRef) => IssueText = fetchIssue,
  unchanged?: UnchangedStateDeps,
): CapDecision {
  // `stop_hook_active` is true on every Stop inside the loop this hook ends, so it is not a reason to allow.
  if (!input.transcript_path) return { stop: false }
  let entries: TranscriptEntry[]
  try {
    entries = parseTranscriptEntries(readFile(input.transcript_path))
  } catch {
    return { stop: false }
  }
  const rejections = trailingStopRejections(entries)
  if (rejections >= 1 && endsWithWaitingLine(entries) && hasWakeAfterLastPush(findCurrentTurn(entries))) {
    return { stop: true, reason: `goal-stop-cap: the thread ends on a WAITING ON line with a wake armed after its last push; allowing the stop after ${rejections} goal rejection${rejections === 1 ? '' : 's'}.` }
  }
  if (unchanged !== undefined) {
    const same = sameStateAsLastStop(input, entries, rejections, unchanged)
    if (same) return { stop: true, reason: `goal-stop-cap: the story's checked state is unchanged since this thread's last Stop; allowing the stop after ${rejections} goal rejection${rejections === 1 ? '' : 's'}.` }
  }
  if (rejections < REJECTION_CAP) return { stop: false }
  // #1080: a goal that can no longer be met (the owner answered, the wording was wrong) loops on these endings whatever the story status.
  if (endsOnJamesEnding(entries)) {
    return { stop: true, reason: `goal-stop-cap: the thread ends on the settle banner or a WAITING ON OWNER line; allowing the stop after ${rejections} consecutive goal rejections.` }
  }
  const ref = goalIssueRef(entries)
  if (!ref) return { stop: false }
  let issue: IssueText
  try {
    issue = readIssue(ref)
  } catch {
    return { stop: false }
  }
  const marker = storyMarkerOf(issue.body, issue.comments)
  if (marker.kind !== 'valid' || !PARKED_STATUSES.has(marker.status)) return { stop: false }
  return {
    stop: true,
    reason:
      `goal-stop-cap: ${ref.owner}/${ref.repo}#${ref.number} reads \`${marker.rawStatus}\`` +
      `${marker.reason ? ` (${marker.reason})` : ''}; allowing the stop after ${rejections} consecutive goal rejections.`,
  }
}

/**
 * #1073: posts this Stop as one turn of the story the transcript names, and stops the thread when the hub answers that the story's budget is spent.
 * No story, an unreadable transcript, no hub, or a hub that does not answer leaves the stop to the other rules.
 */
async function evaluateTurnBudget(
  input: StopHookInput,
  readFile: (path: string) => string,
  recordTurn: (ref: IssueRef) => Promise<TurnVerdict | null>,
): Promise<CapDecision> {
  if (!input.transcript_path) return { stop: false }
  let entries: TranscriptEntry[]
  try {
    entries = parseTranscriptEntries(readFile(input.transcript_path))
  } catch {
    return { stop: false }
  }
  const ref = goalIssueRef(entries)
  if (!ref) return { stop: false }
  const verdict = await recordTurn(ref)
  if (verdict?.stop !== true) return { stop: false }
  return { stop: true, reason: `goal-stop-cap: ${ref.owner}/${ref.repo}#${ref.number}: ${verdict.reason ?? 'its budget is spent'}; the bridge parked the story for ${ownerName()}.` }
}

export interface GoalStopCapIo {
  readStdin(): string
  readTranscript(path: string): string
  readIssue(ref: IssueRef): IssueText
  /** Reads the checked state and keeps the last fingerprint. Absent: a rejection is never judged unchanged. */
  unchanged?: UnchangedStateDeps
  /** #1073: posts one turn to the hub. Absent: no turn is counted. */
  recordTurn?(ref: IssueRef): Promise<TurnVerdict | null>
  out(text: string): void
  err(text: string): void
}

/**
 * docketship#2363: where one turn is posted: the hub (`DOCKETSHIP_HUB_URL` and `DOCKETSHIP_HUB_TOKEN`, from the environment or the env file beside the config) when one is configured.
 * A configured hub that does not answer counts no turn. Undefined when no hub is configured (docketship#4012 removed the local bridge fallback).
 */
export function turnRecorderFor(target: { hub: { url: string; token: string } | null; fetcher?: Parameters<typeof hubTurnRecorder>[1] }): GoalStopCapIo['recordTurn'] {
  return target.hub === null ? undefined : hubTurnRecorder(target.hub, target.fetcher)
}

const processIo: GoalStopCapIo = {
  readStdin: () => fs.readFileSync(0, 'utf8'),
  readTranscript: readTranscriptTail,
  readIssue: fetchIssue,
  unchanged: { readState: fetchGoalState, store: fileFingerprintStore() },
  recordTurn: async (ref) => (await turnRecorderFor({ hub: hubTargetOf({}, () => ports().env.all()) })?.(ref)) ?? null,
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
}

/** The `hook goal-stop-cap` command. Always exits 0: a hook error must not wedge the session. */
export async function goalStopCapMain(_argv: string[], io: GoalStopCapIo = processIo): Promise<number> {
  try {
    const input = JSON.parse(io.readStdin()) as StopHookInput
    const budget = io.recordTurn === undefined ? null : await evaluateTurnBudget(input, io.readTranscript, (ref) => io.recordTurn!(ref))
    const decision = budget?.stop === true ? budget : evaluateGoalStop(input, io.readTranscript, io.readIssue, io.unchanged)
    if (decision.stop) io.out(JSON.stringify({ continue: false, stopReason: decision.reason }) + '\n')
  } catch (error) {
    io.err(`goal-stop-cap: no cap on error: ${String(error)}\n`)
  }
  return 0
}
