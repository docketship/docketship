// Ported from claude-conductor lib/picker/issue-status-cli.ts (INBOX-4). Wired as `docketship issue-status`.
import { hubTargetOf, type HubTargetSource } from '../../config/env-file.js'
import { appWriteGh } from '../../github-app/app-write-gh.js'
import { STATUSES } from '../../producer/common/option-status.js'
import { questionLimitViolation } from '../../core/question-limits.js'
import { isCalendarDate } from '../../../packages/core/src/story-rows.js'
import { extractMarkerRefs } from '../../producer/issue-graph/marker-refs.js'
import { dedupeMarkerRefs, normalizeMarkerRef } from '../../producer/common/issue-marker.js'
import { planStatusWrite, type StatusWrite } from '../../producer/common/status-comment.js'
import { bodyOfGhOutput, commentsOfGhOutput, isMarkerStatus, issueBodyArgs, issueCommentsArgs, setStoryStatus, type MarkerInput } from '../../producer/picker/issue-marker-write.js'
import { ports, type GitHubPort } from '../../ports/index.js'
import { ghPort } from '../../producer/issue-graph/fetch.js'

import { errorMessage } from '../../util/errors.js'
export interface IssueStatusIo {
  gh: Pick<GitHubPort, 'runSync'>
  out(text: string): void
  err(text: string): void
  /** INBOX-5: the clock `--confirm` stamps; absent means the system clock. */
  now?(): Date
  /** #422: called once per marker write, after `gh` answered, with how it went. A `--dry-run` writes nothing and calls it never. */
  wrote?(write: MarkerWrite): void
  /** docketship#5384: the T3 thread the command runs in (T3CODE_THREAD_ID). An `active` write names it. Absent: the write names none. */
  threadId?: string
}

/** #422: one marker write, as the bridge's row log holds it. */
interface MarkerWrite {
  repo: string
  number: number
  status: string
  reason?: string
  until?: string
  refs?: string[]
  outcome: 'accepted' | 'failed'
  text?: string
}

const USAGE = `usage: docketship issue-status [--dry-run] [--until YYYY-MM-DD] [--confirm] [--duplicate-of <number>] [--done-by <ref>] [--ref <owner/repo#N | #N>]... <owner/repo> <number> <status> [reason...]\nstatus: ${STATUSES.join(' | ')}\n--until is required for deferred and rejected for any other status\n--confirm stamps confirmedAt with the current time (INBOX-5)\n--duplicate-of closes the issue as a duplicate of <number>, with status dropped only\n--done-by comments the link <ref>, closes the issue as completed, with status done only\n--ref names an issue or PR that blocks the story, once per blocker, with status blocked only; a bare #N is this repo's\n`

/** A valid command line, as read. */
interface StatusRequest {
  repo: string
  number: number
  status: string
  marker: MarkerInput
  dryRun: boolean
  duplicateOf?: string
  doneBy?: string
}

/** The request `argv` names, or the exit code of a usage error, which `io.err` explains. Calls no `gh`. */
function readIssueStatus(argv: string[], io: IssueStatusIo): StatusRequest | number {
  const dryRun = argv.includes('--dry-run')
  const rest: string[] = []
  let until: string | undefined
  let untilGiven = false
  let confirm = false
  let duplicateOf: string | undefined
  let duplicateOfGiven = false
  let doneBy: string | undefined
  let doneByGiven = false
  const refTexts: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--dry-run' || arg === undefined) continue
    if (arg === '--confirm') {
      confirm = true
      continue
    }
    if (arg === '--duplicate-of') {
      duplicateOfGiven = true
      duplicateOf = argv[i + 1]
      i++
      continue
    }
    if (arg === '--done-by') {
      doneByGiven = true
      doneBy = argv[i + 1]
      i++
      continue
    }
    if (arg === '--ref') {
      refTexts.push(argv[i + 1] ?? '')
      i++
      continue
    }
    if (arg === '--until') {
      untilGiven = true
      until = argv[i + 1]
      i++
      continue
    }
    rest.push(arg)
  }
  const [repo, numberText, status, ...reason] = rest
  if (repo === undefined || !/^[^/\s]+\/[^/\s]+$/.test(repo) || numberText === undefined || !/^\d+$/.test(numberText) || status === undefined) {
    io.err(USAGE)
    return 2
  }
  if (status === 'stale') {
    io.err(`stale is derived from the confirmation clock and cannot be written as a status\n${USAGE}`)
    return 2
  }
  if (!isMarkerStatus(status)) {
    io.err(`unknown status "${status}"\n${USAGE}`)
    return 2
  }
  if (status === 'deferred' && !untilGiven) {
    io.err(`deferred needs --until YYYY-MM-DD\n${USAGE}`)
    return 2
  }
  if (status !== 'deferred' && untilGiven) {
    io.err(`--until is only valid with deferred\n${USAGE}`)
    return 2
  }
  if (untilGiven && (until === undefined || !isCalendarDate(until))) {
    io.err(`--until must be a calendar date, YYYY-MM-DD (got ${JSON.stringify(until ?? null)})\n${USAGE}`)
    return 2
  }
  if (duplicateOfGiven && (status !== 'dropped' || duplicateOf === undefined || !/^\d+$/.test(duplicateOf))) {
    io.err(`--duplicate-of takes an issue number and is only valid with dropped\n${USAGE}`)
    return 2
  }
  if (doneByGiven && (status !== 'done' || doneBy === undefined || doneBy === '')) {
    io.err(`--done-by takes a PR or issue reference and is only valid with done\n${USAGE}`)
    return 2
  }
  if (refTexts.length > 0 && status !== 'blocked') {
    io.err(`--ref is only valid with blocked\n${USAGE}`)
    return 2
  }
  // docketship#686: a blocked marker blocks only on its `refs`, so an issue number in the reason with no --ref would write a marker that blocks on nothing.
  if (status === 'blocked' && refTexts.length === 0 && reason.length > 0 && extractMarkerRefs(reason.join(' '), repo).length > 0) {
    io.err(`the blocked reason names an issue; pass --ref <owner/repo#N | #N> for each issue that blocks the story\n${USAGE}`)
    return 2
  }
  // docketship#3252: a needs-input reason is the question the card shows, so its first sentence keeps the 1b limits; no write happens when it does not.
  const violation = status === 'needs-input' && reason.length > 0 ? questionLimitViolation(reason.join(' ')) : null
  if (violation !== null) {
    io.err(`${violation}\n${USAGE}`)
    return 2
  }
  const refs: string[] = []
  for (const text of refTexts) {
    const ref = normalizeMarkerRef(text, repo)
    if (ref === null) {
      io.err(`--ref must be owner/repo#N or #N (got ${JSON.stringify(text)})\n${USAGE}`)
      return 2
    }
    refs.push(ref)
  }
  const reasonText = reason.length > 0 ? reason.join(' ') : duplicateOf !== undefined ? `duplicate of #${duplicateOf}` : undefined
  const marker: MarkerInput = {
    status,
    ...(reasonText !== undefined ? { reason: reasonText } : {}),
    ...(until !== undefined ? { until } : {}),
    ...(refs.length > 0 ? { refs: dedupeMarkerRefs(refs) } : {}),
    ...(status === 'active' && io.threadId !== undefined && io.threadId.trim() !== '' ? { thread: io.threadId.trim() } : {}),
    ...(confirm ? { confirmedAt: (io.now?.() ?? new Date(ports().clock.now())).toISOString().replace(/\.\d{3}Z$/, 'Z') } : {}),
  }
  return { repo, number: Number(numberText), status, marker, dryRun, ...(duplicateOf !== undefined ? { duplicateOf } : {}), ...(doneBy !== undefined ? { doneBy } : {}) }
}

export function runIssueStatus(argv: string[], io: IssueStatusIo): number {
  const request = readIssueStatus(argv, io)
  if (typeof request === 'number') return request
  const { repo, number, status, marker, dryRun, duplicateOf, doneBy } = request
  if (dryRun) {
    const write = planStatusWrite(bodyOfGhOutput(io.gh.runSync(issueBodyArgs(repo, number)).stdout), commentsOfGhOutput(io.gh.runSync(issueCommentsArgs(repo, number)).stdout), marker)
    io.out(`${write.kind}: ${write.text}\n`)
    return 0
  }
  const write: Omit<MarkerWrite, 'outcome' | 'text'> = {
    repo,
    number,
    status,
    ...(marker.reason !== undefined ? { reason: marker.reason } : {}),
    ...(marker.until !== undefined ? { until: marker.until } : {}),
    ...(marker.refs !== undefined ? { refs: marker.refs } : {}),
  }
  let written: StatusWrite
  try {
    // INBOX-5: the exits close the issue before the marker is written, so a failed close leaves the marker as it was.
    if (duplicateOf !== undefined) io.gh.runSync(['issue', 'close', String(number), '--repo', repo, '--duplicate-of', duplicateOf])
    if (doneBy !== undefined) {
      io.gh.runSync(['issue', 'comment', String(number), '--repo', repo, '--body', `Done by ${doneBy}.`])
      io.gh.runSync(['issue', 'close', String(number), '--repo', repo, '--reason', 'completed'])
    }
    written = setStoryStatus(repo, number, marker, io.gh)
  } catch (error) {
    io.wrote?.({ ...write, outcome: 'failed', text: errorMessage(error) })
    throw error
  }
  io.wrote?.({ ...write, outcome: 'accepted' })
  io.out(`${written.text.split('\n')[0]}\n`)
  return 0
}

/** #2233: where the marker write is reported: the hub's row log. */
export interface BridgeReport extends HubTargetSource {
  /** Default: the global `fetch`. */
  fetch?: typeof fetch
}

/** #422, #2233: tells the hub about each marker write so the row's log holds it. A hub that is down, refuses, or is not configured changes nothing: the marker is already on GitHub. */
async function reportToBridge(writes: readonly MarkerWrite[], report: BridgeReport): Promise<void> {
  if (writes.length === 0) return
  const hub = hubTargetOf(report, () => ports().env.all())
  if (hub === null) return
  const base = hub.url.replace(/\/+$/, '')
  for (const { repo, number, ...body } of writes) {
    try {
      await (report.fetch ?? ports().env.fetch)(`${base}/api/rows/${encodeURIComponent(`story:${repo}#${number}`)}/log`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${hub.token}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(1500),
      })
    } catch {
      // The hub is not reachable; there is no row log to write to.
    }
  }
}

/** `runIssueStatus`, then one report to the hub per marker write; a write that threw is reported before the error is rethrown. */
export async function runIssueStatusReporting(argv: string[], io: IssueStatusIo, report: BridgeReport = {}): Promise<number> {
  const writes: MarkerWrite[] = []
  const reporting: IssueStatusIo = { ...io, wrote: (write) => void writes.push(write) }
  try {
    return runIssueStatus(argv, reporting)
  } finally {
    await reportToBridge(writes, report)
  }
}

/** The `issue-status` subcommand of `docketship`, against the real `gh`. docketship#5134: it writes as the App (`appWriteGh`); `--dry-run` writes nothing and asks for no token. */
export async function issueStatusMain(argv: string[], envFile?: string): Promise<number> {
  const threadId = ports().env.all().T3CODE_THREAD_ID
  const io: IssueStatusIo = { gh: ghPort, out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text), ...(threadId === undefined ? {} : { threadId }) }
  const request = readIssueStatus(argv, io)
  if (typeof request === 'number') return request
  const gh = request.dryRun ? ghPort : await appWriteGh(request.repo, ghPort, io.err, envFile)
  return gh === null ? 1 : runIssueStatusReporting(argv, { ...io, gh })
}
