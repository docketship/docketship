// #950: `docketship done-check <owner/repo> <pr>` runs a PR's `cmd:` and `journey:` Done-when items at the PR's head SHA, in a scratch
// worktree, with the Node version the repo's CI uses, then posts a `docketship/done-when` commit status and one PR comment.
// #1145: `done-check <owner/repo> <pr> --at <merge sha>` runs the same items at a merge commit instead (the post-merge proof the
// bridge owns), substituting `<merge sha>` and checking passed items off under `## Handoff` on each closing issue.
// The thread that wrote the code no longer reports its own check (docs/analysis/2026-10-27-verification-lessons.md, step 5).
//
// An item the runner cannot run honestly is `unrunnable: <reason>` and does not pass: a placeholder it cannot fill, a write to
// GitHub (running the item unattended would repeat the write), an absolute `/Users` or `/home` path this machine lacks, or a
// `journey:` item this machine cannot run (no sandbox runner, or no `<feature>/<name>` ref). So is a `post-deploy` item that reads a variable the runner does not have (docketship#4780).
// So is, at the PR head of a repo that builds `docketship`, an after-merge item that runs `docketship` with no build before it (docketship#4786).
// #1084: a `journey:` item runs through the journey runner (`src/verify/journeys.ts`) on a sandbox picker built from the checkout, so
// it proves the commit under check, not the picker the bridge happens to run. The feature map is the checkout's own `verify/features/`.
// All journey items of a run share one sandbox build and one read of its page. An item may declare a known-bad case with `` known-bad: `<command>` ``: a second
// command that runs the same check on input it must reject. The item fails when that command exits 0.
// docketship#4144: a `journey:` item of a flux repo (`FLUX_JOURNEY_REPOS`) runs in the checkout through its own `scripts/flux-ctl up`, `journey <ref>` and `down`
// (one stack per run, always stopped), and the run posts a `docketship/journeys` commit status beside `docketship/done-when`.
// docketship#4700: a PR on a story branch whose body neither closes that story nor links it with `Refs` or `Part of` posts a red `docketship/done-when` that names
// `Closes #N` and runs no item: merged as it is, the story would stay open and its `cmd:` items would not run at the merge commit.
// docketship#3290: a body that an outside login wrote or last edited supplies no item. `readItems` reads each source body's author and newest editor (docketship#4240: the docketship App passed over) first;
// one untrusted source stops the run, which posts `docketship/done-when` as `pending` with `untrusted body: <ref>` and starts no command.
// docketship#4278: an untrusted body whose whole edit history never held a `cmd:` or `journey:` item stops nothing and supplies no text. A run with no item to run
// and no body to hold posts no status. When the head still carries a pending `untrusted body` status, it replaces that with `success` only if it read every body the
// status names and none of the bodies it read ever held an item.
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { ClosingRefSchema, sameRepoNumbers } from '../core/closing-refs.js'
import { DONE_WHEN_CONTEXT, JOURNEYS_CONTEXT, UNTRUSTED_BODY_VALUE, planDoneCheckWrite, type PrComment } from '../core/done-when-line.js'
import { storyNumberOfBranch } from '../core/story-branch.js'
import { isDocketshipAppLogin } from '../core/trust.js'
import { bodyLinksIssueOpen, closingIssuesFromBody } from '../github-mirror/closing-keywords.js'
import { awaitsRunOutput } from '../core/run-step.js'
import { BUILD_STEP_RE, VERIFY_LIVE_ITEM, cmdWordMessage, findRefusedChanges, findWrite, firstCommandWord, isNumberClaim, missingFileOf, runsDoneCheck, runsUnbuiltDocketship, scanDoneWhenItems, unfilledPlaceholder, unreadCmdLineFindings, type JoinedCommand } from '../core/done-when-items.js'
import { declaredBins, missingUndeclaredProgram } from '../core/pnpm-exec.js'
import { unsetVariables } from '../core/unset-variables.js'
import type { UnsetVariableItem } from '../core/model.js'
import { outputHasClaim } from '../core/done-check-claim.js'
import { createPrintedCheck, type PrintedCheck } from '../core/printed-claim.js'
import { mergeStreamTails } from '../core/stream-tails.js'
import { normalizeIssueBody } from '../core/issue-body.js'
import { isReviewItemAccepted, ownerDoneWhenItems, stripAcceptedMarkerLines } from '../core/review-items.js'
import { isTrustedLogin } from '../core/trust.js'
import { lineEditors, removalEditors, type BodyVersion } from '../core/line-provenance.js'
import { readRepoFile } from '../policy/repo-file.js'
import { ports, RunError } from '../ports/index.js'
import { nodeGitRunner, retryHalfWrittenWorktree, retryLostRefLock, SLOW_GIT_TIMEOUT_MS, type GitRunner } from '../producer/common/git.js'
import { open as openPicker } from '../sandbox/drive-cli.js'
import { readPage, type DriveSnapshot } from '../sandbox/drive-snapshot.js'
import { FLUX_JOURNEY_REPOS } from '../verify/feature-entry.js'
import { journeyRefOfLine, readJourneyMap, runLiveJourneys, type JourneyResult } from '../verify/journeys.js'
import type { GitHubPort, RunResult } from '../ports/index.js'
import { appWriteGhAsync } from '../github-app/app-write-gh.js'
import { editBody } from '../github-writes/body-edit.js'
import { ghPort } from '../producer/issue-graph/fetch.js'
import { errorMessage } from '../util/errors.js'
import { DONE_CHECK_LIMIT_MS } from '../../packages/core/src/run-limit.js'

export const DONE_CHECK_CONTEXT = DONE_WHEN_CONTEXT
const FLUX_CTL = path.join('scripts', 'flux-ctl')
/** The limit on one Done-when command. docketship#5385: `--item-timeout <minutes>` replaces it for one run. */
export const ITEM_TIMEOUT_MS = 10 * 60_000
/** docketship#5385: the clause an unrunnable item caused by the time limit ends with, so the PR comment says how to raise the limit. */
const RAISE_LIMIT_HINT = 'raise it with `docketship done-check <owner/repo> <pr> --item-timeout <minutes>`, or with a `Done-check item limit: <minutes> minutes` line in the PR body'
const timedOutReason = (timeoutMs: number): string => `timed out after ${timeoutMs / 60_000} min; ${RAISE_LIMIT_HINT}`
const COMMAND_NOT_FOUND_EXIT = 127
/** A full-suite item prints more than Node's 1 MiB default; past the cap the child is killed and the item reads `exited by signal or timeout` (#1527). */
const ITEM_MAX_BUFFER = 256 * 1024 * 1024
/** The lines of an item's output a comment shows. docketship#4039: `execShell` keeps no more than this per stream, so an item that prints 6 MB holds these lines and a count, not 6 MB. */
const COMMENT_TAIL_LINES = 40
const USAGE = 'usage: docketship done-check <owner/repo> <pr> [--at <merge sha>] [--repo-dir <dir>] [--item-timeout <minutes>]\n'

export interface DoneCheckItem {
  tag: 'cmd' | 'journey'
  /** The item as written, tag included. */
  text: string
  /** The shell command in the item's first command-like backtick span after the tag (a bare filename or a `<slug>` path pattern is skipped, #1221), without a trailing `exits N`; null when the item has none. */
  command: string | null
  /** docketship#4323: the item is marked `post-deploy`, so before the merge it is left for the merge commit. */
  postDeploy: boolean
  /** docketship#4762: the item names a bare `<merge sha>` before its command, so before the merge it is left for the merge commit. */
  atMergeSha: boolean
  expectExit: number
  /** What the item says `command` prints. A whole number (docketship#4277) must be the last stdout line; other text (docketship#4373) must be on some line of stdout or stderr. */
  expectPrints?: string
  /** docketship#4179: the commands the item joins to `command`; each runs after it, in its own shell at the checkout root. */
  joined: JoinedCommand[]
  /** docketship#4181: the later spans that start with a known program and that done-check does not run. */
  skipped: string[]
  /** The command from `` known-bad: `<command>` ``, which must exit non-zero; null when the item declares none. */
  knownBad: string | null
  /** The `<feature>/<name>` a `journey:` item names (#1084); null for a `cmd:` item and for a `journey:` item that names none. */
  journeyRef: string | null
}

/** The `cmd:` and `journey:` bullets under the body's `## Done when` heading, in order. A body with no such heading has none. */
export function parseDoneCheckItems(body: string): DoneCheckItem[] {
  return scanDoneWhenItems(body).map((item) => ({
    tag: item.tag,
    text: `${item.tag}: ${item.rest}`.trim(),
    command: item.command,
    postDeploy: item.postDeploy,
    atMergeSha: item.atMergeSha,
    expectExit: item.expectExit,
    ...(item.expectPrints === undefined ? {} : { expectPrints: item.expectPrints }),
    joined: item.joined,
    skipped: item.skipped,
    knownBad: item.knownBad,
    journeyRef: item.tag === 'journey' ? journeyRefOfLine(item.line) : null,
  }))
}

export { firstCommandWord, findWrite }


export const MACHINE_PATH_RE = /(?<![\w:/.~-])\/(?:Users|home)\/[^\s'"`;|&)<>]+/g
const NVM_NODE_RE = /\/[^\s'"`;|&]*\/\.nvm\/versions\/node\/v[\d.]+\/bin\/node\b/

interface PreparedCommand {
  command: string
  unrunnable: string | null
  /** #1563: before the merge, an item that names `<merge sha>` (in its command, or bare before it, docketship#4762), or is marked `post-deploy` (docketship#4323), runs only at the merge commit. */
  afterMerge?: true
  /** docketship#4780: the command of a `post-deploy` item is unrunnable because it reads a variable the runner does not have. */
  unsetVariable?: true
}

/**
 * `<pr>` becomes the PR number and `<sha>` or `<head sha>` the head SHA; in post-merge mode (`mergeSha` set) `<merge sha>` becomes the
 * merge commit; before the merge, an item that names it in its command or bare before it (docketship#4762), or is marked `post-deploy` (docketship#4323), is left for the merge commit (#1563). Any other `<...>` placeholder makes the
 * item unrunnable. A missing `.nvm` node path is replaced by the CI Node binary.
 */
function prepareCommand(item: DoneCheckItem, ctx: { pr: number; sha: string; mergeSha?: string | null; ciNode: string | null; pathExists(p: string): boolean }): PreparedCommand {
  if (item.command === null) return { command: '', unrunnable: 'the item has no command in backticks' }
  let command = item.command.replace(/<pr>/g, String(ctx.pr)).replace(/<(?:head )?sha>/g, ctx.sha)
  if (ctx.mergeSha != null) command = command.replace(/<merge sha>/g, ctx.mergeSha)
  const placeholder = unfilledPlaceholder(command)
  if (placeholder !== null) return { command, unrunnable: `placeholder ${placeholder} has no value before the merge` }
  if (command.includes('<merge sha>') || ((item.postDeploy || item.atMergeSha) && ctx.mergeSha == null)) return { command, unrunnable: null, afterMerge: true }
  const write = findWrite(command)
  if (write !== null) return { command, unrunnable: `the command writes to GitHub or the tracker (${write}); an unattended run would repeat the write` }
  if (runsDoneCheck(command)) return { command, unrunnable: 'the command runs done-check, which would recurse' }
  command = command.replace(new RegExp(NVM_NODE_RE, 'g'), (nodePath) => (ctx.pathExists(nodePath) || ctx.ciNode === null ? nodePath : ctx.ciNode))
  for (const m of command.matchAll(MACHINE_PATH_RE)) {
    const p = m[0].replace(/[.,:]+$/, '')
    if (!ctx.pathExists(p)) return { command, unrunnable: `path ${p} does not exist on this machine` }
  }
  return { command, unrunnable: null }
}

/** docketship#4780: `step` of a `post-deploy` item, unrunnable when it would start with a variable it reads and `env` lacks. A deployed check reads the deploy's own settings (`$DATABASE_URL`), which the runner is not given. */
function requireVariables<T extends PreparedCommand>(item: DoneCheckItem, step: T, env: NodeJS.ProcessEnv, which: '' | 'joined '): T {
  if (!item.postDeploy || step.unrunnable !== null || step.afterMerge === true) return step
  const missing = unsetVariables(step.command, env)
  if (missing.length === 0) return step
  return { ...step, unsetVariable: true, unrunnable: `the ${which}command reads ${missing.map((name) => `$${name}`).join(', ')}, which ${missing.length === 1 ? 'is' : 'are'} not set in the done-check runner's environment` }
}

interface ExecResult {
  code: number | null
  /** stdout then stderr. docketship#4039: the last `COMMENT_TAIL_LINES` lines of each, not the whole output. docketship#4239: at most `COMMENT_TAIL_LINES` lines in all, split so neither stream pushes the other out. */
  output: string
  /** docketship#4277: the last lines of stdout alone, which a printed-number claim reads. Absent (a fake with one stream): `output` is stdout. */
  stdout?: string
  /** docketship#4039: the lines dropped from the front of `output`. */
  cutLines?: number
  /** docketship#4327: the runner stopped the command at its time limit. An item with no exit code for another reason (a signal from outside) leaves this unset. */
  timedOut?: boolean
}

interface ExecOptions {
  cwd: string
  env: NodeJS.ProcessEnv
  input: string
  timeoutMs: number
  signal?: AbortSignal
  onLine?: (line: string) => void
}

interface Checkout {
  dir: string
  cleanup(): Promise<void>
}

export interface DoneCheckIo {
  gh: Pick<GitHubPort, 'run'>
  /**
   * docketship#5370: the `gh` a PR or issue comment and an issue-body edit on `repo` are written with, as the App; null writes nothing. Absent: `gh`.
   * Commit statuses and reads stay on `gh`: the App's thread token cannot write a status (docketship#4739).
   */
  commentGh?: (repo: string) => Promise<Pick<GitHubPort, 'run'> | null>
  /** A scratch worktree of the PR's head `sha`; rejects when the PR no longer points at `sha`. */
  checkout(pr: number, sha: string, signal?: AbortSignal): Promise<Checkout>
  /** A scratch worktree of an already-landed commit (a merge commit), for `--at` (#1145). */
  checkoutAt?(sha: string, signal?: AbortSignal): Promise<Checkout>
  /** docketship#2559: `signal` aborts the command and everything it started. docketship#4373: `onLine` gets each output line, the ones `output` drops included. */
  exec(command: string, opts: ExecOptions): Promise<ExecResult>
  /** #1084: builds the picker in `checkoutDir`, starts a sandbox from it, reads its page once and stops the sandbox; rejects with the failing step. Absent: `journey:` items are unrunnable. */
  sandboxSnapshot?(checkoutDir: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<DriveSnapshot>
  /** The `bin` directory of an installed Node whose major version is `major`; null when none is installed. */
  nodeBinDir(major: string): string | null
  /** docketship#4158: the `bin` directory of the Node running this process when its major is `major`; used when no installed Node has that major. Absent: no fallback. */
  runningNodeBinDir?(major: string): string | null
  pathExists(p: string): boolean
  out(text: string): void
  err(text: string): void
}

type ItemStatus = 'pass' | 'fail' | 'unrunnable' | 'after-merge' | 'awaits-deploy'

/** docketship#4503: the bins the dependencies of the repo at `dir` ship; null when unknown (see `declaredBins`). */
export const repoBinsAt = (dir: string): ReadonlySet<string> | null =>
  declaredBins((file) => {
    try {
      return readFileSync(path.join(dir, file), 'utf8')
    } catch {
      return null
    }
  })

/** A run passes when every item passed or waits for the merge commit (#1563). */
const allPassed = (results: ItemResult[]): boolean => results.every((r) => r.status === 'pass' || r.status === 'after-merge')

export interface ItemResult {
  item: DoneCheckItem
  status: ItemStatus
  reason: string | null
  /** Output lines, each prefixed with the short head SHA. docketship#4039: the last `COMMENT_TAIL_LINES` plus any a command printed before them. */
  lines: string[]
  /** docketship#4039: the lines the command printed before `lines`, dropped as they arrived. */
  cutLines?: number
  /** docketship#4780: `unrunnable` because the item reads a variable the runner does not have. */
  unsetVariable?: true
  /** A hub guards run cut the pytest FAILED line from its comment: the test runner's failure lines (pytest `FAILED`/`ERROR`, vitest `FAIL`) a red item printed, kept as they arrived so the cut lines cannot drop them. */
  failingLines?: string[]
}

/** pytest's short summary line for a failed or errored test (`FAILED path.py::name - reason`, `ERROR path.py - reason`). */
const PYTEST_FAILURE_RE = /^(?:FAILED|ERROR) \S+\.py\b/
/** docketship#5151: vitest's line for a failing test file (` FAIL  tests/a.test.ts > suite > name`). */
const VITEST_FAILURE_RE = /^\s*FAIL\s+\S+\.(?:test|spec)\.[cm]?[jt]sx?/
/** The most failure lines one item keeps; a run with more fails lists the first ones. */
const FAILING_LINES_MAX = 20

const stampLines = (sha: string, output: string): string[] =>
  output.split('\n').filter((l, i, all) => !(l === '' && i === all.length - 1)).map((l) => `[${sha.slice(0, 7)}] ${l}`)

/** docketship#2635: the most one `gh` call of a run may take. A `gh` that never answers still ends here when the run has no signal (the CLI). */
const GH_TIMEOUT_MS = 60_000

/**
 * One `gh` call, async so the event loop stays free while it waits. docketship#2693: `signal` kills a call that is waiting, and the read rejects with the signal's reason.
 * A call that did not answer within `GH_TIMEOUT_MS` fails the run, naming the call.
 */
export async function ghRead(io: Pick<DoneCheckIo, 'gh'>, args: readonly string[], signal?: AbortSignal): Promise<RunResult> {
  signal?.throwIfAborted()
  try {
    return await io.gh.run(args, { timeoutMs: GH_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) })
  } catch (error) {
    if (signal?.aborted === true) throw signal.reason
    if (error instanceof RunError && error.killed) throw new Error(`gh ${args.slice(0, 3).join(' ')} did not answer within ${GH_TIMEOUT_MS / 1000} s`)
    throw error
  }
}

/**
 * docketship#5370: one `gh` write that carries a person-visible author, a PR or issue comment or an issue-body edit, through `io.commentGh(repo)` so it shows the App.
 * A lookup that answers null wrote nothing, and the run goes on.
 */
export async function ghWrite(io: Pick<DoneCheckIo, 'gh' | 'commentGh' | 'err'>, repo: string, args: readonly string[], signal?: AbortSignal): Promise<void> {
  const writer = io.commentGh === undefined ? io.gh : await io.commentGh(repo)
  if (writer === null) {
    io.err(`done-check: no App token for ${repo}, so \`gh ${args.slice(0, 2).join(' ')}\` was not written\n`)
    return
  }
  await ghRead({ gh: writer }, args, signal)
}

/** docketship#432: the `gh` an `editBody` call runs through: a read goes through `io.gh`, a write through `ghWrite` so it carries the App. */
function bodyEditGh(io: Pick<DoneCheckIo, 'gh' | 'commentGh' | 'err'>, repo: string, signal?: AbortSignal): Pick<GitHubPort, 'run'> {
  return {
    run: async (args) => {
      if (!args.includes('PATCH')) return ghRead(io, args, signal)
      await ghWrite(io, repo, args, signal)
      return { stdout: '', stderr: '' }
    },
  }
}

const PrCommentSchema = z.object({ id: z.number(), type: z.string().nullable(), body: z.string().nullable() })

/** docketship#5402: a PR's comments in posting order; a line that is not a comment is skipped. */
function prCommentsOf(stdout: string): PrComment[] {
  return stdout.split('\n').flatMap((line) => {
    try {
      const parsed = PrCommentSchema.safeParse(JSON.parse(line))
      return parsed.success ? [{ id: parsed.data.id, type: parsed.data.type ?? '', body: parsed.data.body ?? '' }] : []
    } catch {
      return []
    }
  })
}

/**
 * docketship#5402: puts a run's comment on the PR. GitHub sends no notification for an edit, so the App's one done-check comment is edited in place and every earlier run
 * shrinks to its first line (`planDoneCheckWrite`). A read that fails posts a new comment, as every run did before.
 */
async function postDoneCheckComment(io: DoneCheckIo, repo: string, pr: number, result: string, signal?: AbortSignal): Promise<void> {
  let comments: PrComment[] = []
  try {
    comments = prCommentsOf((await ghRead(io, ['api', `repos/${repo}/issues/${pr}/comments`, '--paginate', '--jq', '.[] | {id, type: .user.type, body} | tojson'], signal)).stdout)
  } catch (error) {
    if (signal?.aborted === true) throw error
    io.err(`done-check: could not read the comments of ${repo}#${pr}, so the result is posted as a new comment: ${error instanceof Error ? error.message : String(error)}\n`)
  }
  const write = planDoneCheckWrite(comments, result)
  if (write.kind === 'update') return ghWrite(io, repo, ['api', `repos/${repo}/issues/comments/${write.id}`, '-X', 'PATCH', '-f', `body=${write.text}`], signal)
  await ghWrite(io, repo, ['pr', 'comment', String(pr), '--repo', repo, '--body', write.text], signal)
  if (write.kind === 'repost') await ghWrite(io, repo, ['api', `repos/${repo}/issues/comments/${write.deleteId}`, '-X', 'DELETE'], signal)
}

/** One command of an item, ready to run, with the exit code it must end in and what the item says it prints. */
type PreparedStep = PreparedCommand & { expectExit: number; expectPrints?: string }

/** docketship#4277: the most of a printed line a failure reason quotes; the item's log holds the whole line. */
const PRINTED_QUOTE_CHARS = 80

const lastLine = (output: string): string | undefined => output.split('\n').map((line) => line.trim()).filter((line) => line !== '').at(-1)

const quoted = (line: string): string => `\`${line.slice(0, PRINTED_QUOTE_CHARS)}\``

const printedOther = (line: string | undefined, expected: string): string => `printed ${line === undefined ? 'nothing' : quoted(line)}, the item says it prints \`${expected}\``

/** docketship#4277: why `stdout` contradicts a claim that the command prints the number `expected`; null when its last non-blank line, trimmed, is that number. Earlier lines are build or setup output. */
function numberMismatch(stdout: string, expected: string): string | null {
  const last = lastLine(stdout)
  return last === expected ? null : printedOther(last, expected)
}

/** docketship#4373: why the output contradicts a claim that the command prints the text `expected`; null when `check`, which saw the lines as they arrived, holds it. */
function textMismatch(check: PrintedCheck, output: string, expected: string): string | null {
  for (const line of output.split('\n')) check.see(line)
  if (check.holds()) return null
  const failure = check.contradiction()
  const last = lastLine(output)
  if (failure !== null || last === undefined) return printedOther(failure ?? last, expected)
  return `no output line holds \`${expected}\`, which the item says it prints; the last line is ${quoted(last)}`
}

async function runItem(item: DoneCheckItem, sha: string, steps: readonly PreparedStep[], badPrepared: PreparedCommand | null, io: DoneCheckIo, run: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal }): Promise<ItemResult> {
  // docketship#4179: one command that cannot run, or that waits for the merge commit, holds back the whole item, so no part of it reads passed.
  const refused = steps.find((step) => step.unrunnable !== null)
  if (refused !== undefined) return { item, status: 'unrunnable', reason: refused.unrunnable, lines: [], ...(refused.unsetVariable === true ? { unsetVariable: true } : {}) }
  if (steps.some((step) => step.afterMerge === true)) return { item, status: 'after-merge', reason: 'runs at the merge commit once the PR merges', lines: [] }
  if (badPrepared?.unrunnable != null) return { item, status: 'unrunnable', reason: `known-bad command: ${badPrepared.unrunnable}`, lines: [], ...(badPrepared.unsetVariable === true ? { unsetVariable: true } : {}) }
  const lines: string[] = []
  let cutLines = 0
  // The runner keeps only the output's last lines, so a failure line printed before them is kept here as it arrives.
  const failing: string[] = []
  const red = (result: ItemResult): ItemResult => (failing.length === 0 ? result : { ...result, failingLines: failing })
  for (const [index, step] of steps.entries()) {
    run.signal?.throwIfAborted()
    const printed = step.expectPrints === undefined || isNumberClaim(step.expectPrints) ? null : createPrintedCheck(step.expectPrints)
    const onLine = (line: string): void => {
      printed?.see(line)
      if (failing.length < FAILING_LINES_MAX && (PYTEST_FAILURE_RE.test(line) || VITEST_FAILURE_RE.test(line))) failing.push(line)
    }
    const ran = await io.exec(step.command, { ...run, input: '', onLine })
    if (index > 0) lines.push(`[${sha.slice(0, 7)}] joined \`${step.command}\`: exit ${ran.code}`)
    lines.push(...stampLines(sha, ran.output))
    cutLines += ran.cutLines ?? 0
    // #2037: the shell's 127 means the command word is not a program, as when a prose span such as `Run the schema migration` was read as the command. It is a bad item, not failing code.
    if (ran.code === COMMAND_NOT_FOUND_EXIT && step.expectExit !== COMMAND_NOT_FOUND_EXIT) {
      // docketship#103: `nice .venv/bin/python` exits 127 for the missing file, so the reason names that file, not `nice`.
      const missing = missingFileOf(ran.output, firstCommandWord(step.command))
      if (missing !== null) return { item, status: 'unrunnable', reason: `file not found: ${missing}`, lines, cutLines }
      return { item, status: 'unrunnable', reason: `command not found: ${firstCommandWord(step.command) ?? step.command}`, lines, cutLines }
    }
    // docketship#4327: a command the runner stopped at its time limit says nothing about the code, so it is unrunnable here, and a Fix thread's push cannot change it.
    if (ran.timedOut === true) {
      return red({ item, status: 'unrunnable', reason: timedOutReason(run.timeoutMs), lines, cutLines })
    }
    // docketship#4327: pnpm cannot find a command because the checkout was never installed. The runner does not install, so no push fixes it.
    if (ran.code !== step.expectExit && outputHasClaim(ran.output, 'command-missing') && io.pathExists(path.join(run.cwd, 'pnpm-lock.yaml')) && !io.pathExists(path.join(run.cwd, 'node_modules'))) {
      return { item, status: 'unrunnable', reason: 'the checkout has a pnpm-lock.yaml and no node_modules, and the runner does not run pnpm install', lines, cutLines }
    }
    // docketship#4503: pnpm found no program that no declared dependency ships, so the item names a program of the author's machine.
    const undeclared = ran.code === step.expectExit ? null : missingUndeclaredProgram(step.command, ran.output, repoBinsAt(run.cwd))
    if (undeclared !== null) {
      return { item, status: 'unrunnable', reason: `pnpm found no command \`${undeclared}\`, and no dependency the repo declares ships a bin by that name`, lines, cutLines }
    }
    const which = index === 0 ? '' : `\`${step.command}\` `
    if (ran.code !== step.expectExit) {
      return red({ item, status: 'fail', reason: `${which}exited ${ran.code === null ? 'by signal or timeout' : ran.code}, expected ${step.expectExit}`, lines, cutLines })
    }
    const mismatch = step.expectPrints === undefined ? null : printed === null ? numberMismatch(ran.stdout ?? ran.output, step.expectPrints) : textMismatch(printed, ran.output, step.expectPrints)
    if (mismatch !== null) return red({ item, status: 'fail', reason: `${which}${mismatch}`, lines, cutLines })
  }
  if (badPrepared !== null) {
    const bad = await io.exec(badPrepared.command, { ...run, input: '' })
    lines.push(`[${sha.slice(0, 7)}] known-bad \`${badPrepared.command}\`: exit ${bad.code}`, ...stampLines(sha, bad.output))
    cutLines += bad.cutLines ?? 0
    // docketship#4327: a known-bad case the runner stopped at its time limit never showed whether the command rejects it.
    if (bad.timedOut === true) return { item, status: 'unrunnable', reason: `known-bad \`${badPrepared.command}\` ${timedOutReason(run.timeoutMs)}`, lines, cutLines }
    if (bad.code === 0) return { item, status: 'fail', reason: `exited 0 on its declared known-bad case \`${badPrepared.command}\``, lines, cutLines }
  }
  return { item, status: 'pass', reason: null, lines, cutLines }
}

const PrSchema = z.object({
  headRefOid: z.string().regex(/^[0-9a-f]{40}$/),
  headRefName: z.string().default(''),
  body: z.string().nullable().default(''),
  closingIssuesReferences: z.array(ClosingRefSchema).default([]),
})

/** docketship#3837: the status description names each open `owner:` item after the counts. An owner item never changes the state; only `cmd:` and `journey:` results do. */
export function statusDescription(results: ItemResult[], ownerOpen: readonly string[] = []): string {
  const count = (s: ItemStatus): number => results.filter((r) => r.status === s).length
  const later = count('after-merge')
  const waiting = count('awaits-deploy')
  const text = `${count('pass')} passed, ${count('fail')} failed, ${count('unrunnable')} unrunnable${later > 0 ? `, ${later} after the merge` : ''}${waiting > 0 ? `, ${waiting} waiting on the deploy` : ''} of ${results.length}${ownerOpen.length > 0 ? `; owner open: ${ownerOpen.join(' | ')}` : ''}`
  return text.length > 140 ? text.slice(0, 140) : text
}

export function commentBody(sha: string, nodeNote: string, results: ItemResult[], limitNote: string | null = null): string {
  const blocks = results.map((r) => {
    const head = `- ${r.status === 'pass' ? '[x]' : '[ ]'} **${r.status}**${r.reason === null ? '' : `: ${r.reason}`}\n  ${r.item.text}`
    if (r.lines.length === 0) return head
    const shown = r.lines.slice(-COMMENT_TAIL_LINES)
    const cutCount = (r.cutLines ?? 0) + r.lines.length - shown.length
    const cut = cutCount > 0 ? `[${sha.slice(0, 7)}] (${cutCount} earlier lines cut)\n` : ''
    // A failure line the tail does not show is listed first, so the comment names the failing test.
    const unseen = (r.failingLines ?? []).filter((line) => !shown.some((s) => s.endsWith(line)))
    const failing = unseen.length === 0 ? '' : `\n\n  Failing lines in the cut output:\n\n  \`\`\`\n${unseen.map((l) => `  ${l}`).join('\n')}\n  \`\`\``
    return `${head}${failing}\n\n  \`\`\`\n${cut}${shown.map((l) => `  ${l}`).join('\n')}\n  \`\`\``
  })
  return `docketship done-check at \`${sha}\` (${nodeNote}): ${statusDescription(results)}\n\n${limitNote === null ? '' : `${limitNote}\n\n`}${blocks.join('\n\n')}\n`
}

interface DoneCheckOutcome {
  sha: string
  results: ItemResult[]
  nodeNote: string
  comment: string
  closingIssueNumbers: number[]
}

export interface DoneCheckRun {
  code: number
  /** The full run's results; null when the run never started (bad usage, unmerged PR, no items). */
  outcome: DoneCheckOutcome | null
  /** #2260: set when the run refused to start because the PR's head (`--expect-sha`) or merge commit (`--at`) is not the commit the caller named; this is the commit the PR has. */
  shaMismatch?: string
  /** #2352: set when the PR has no `cmd:` or `journey:` items. The run started nothing and has nothing to prove; `code` is 1 for a human run unless the run replaced a red status with `success` (#4700, #4789), and a post-merge caller treats it as finished, not failed. */
  noItems?: true
  /** docketship#3877: set when the run judged a body untrusted and ran no command; the hub records `untrusted body` for it, so a trusted login's later edit earns a rerun. */
  untrusted?: true
  /** docketship#4415: set when a merge-commit run is not green only because `post-deploy` items wait on the owner's deploy. The hub records `waiting` for it, not `failed`. */
  awaitsDeploy?: true
  /** docketship#4643: set when a merge-commit run is red and every red item is a `post-deploy` item. The hub holds such a run as `waiting` while the merge is not deployed. */
  postDeployOnly?: true
  /** docketship#4797: set when a merge-commit run is red and every red item reads a variable the runner does not have; one entry for each. Another run cannot change that result. */
  unsetVariableItems?: UnsetVariableItem[]
}

/** docketship#5385: the milliseconds in a `--item-timeout` value of positive minutes (fractions allowed); null for a missing, zero, negative or non-numeric value. */
function itemTimeoutOf(minutes: string | undefined): number | null {
  if (minutes === undefined || !/^(?:\d+|\d*\.\d+)$/.test(minutes)) return null
  const ms = Number(minutes) * 60_000
  return ms > 0 ? ms : null
}

/** docketship#5395: the line a PR body writes to ask for a longer item limit, for example `Done-check item limit: 30 minutes`. The line stands alone; the same words inside a sentence ask for nothing. */
const ITEM_LIMIT_LINE_RE = /^[ \t]*done-check item limit:[ \t]*(\d+(?:\.\d+)?|\.\d+)[ \t]*(?:min|mins|minute|minutes)?[ \t]*$/im

/**
 * docketship#5395: the item limit of a run. `--item-timeout` wins; without it the PR body's `Done-check item limit:` line asks, then the repo file's `done_check.item_limit`
 * (`repoMs`), and with neither the 10-minute default holds.
 * The hub stops waiting on a whole run at `DONE_CHECK_LIMIT_MS` (25 minutes), so an ask above that is held to it, and `note` says so for the PR comment.
 */
function resolveItemLimit(flagMs: number | undefined, prBody: string | null | undefined, repoMs: number | null): { ms: number; note: string | null } {
  if (flagMs !== undefined) return { ms: flagMs, note: null }
  const bodyMs = itemTimeoutOf(ITEM_LIMIT_LINE_RE.exec(prBody ?? '')?.[1])
  const asked = bodyMs ?? repoMs
  if (asked === null) return { ms: ITEM_TIMEOUT_MS, note: null }
  if (asked <= DONE_CHECK_LIMIT_MS) return { ms: asked, note: null }
  const limitMin = DONE_CHECK_LIMIT_MS / 60_000
  const who = bodyMs !== null ? 'The PR asked for' : "The repo's `.github/docketship.yml` sets"
  return { ms: DONE_CHECK_LIMIT_MS, note: `${who} an item limit of ${asked / 60_000} min. The hub's ${limitMin}-minute run limit stops the whole run, so each item is held to ${limitMin} min.` }
}

/**
 * The `done_check.item_limit` of the repo's `.github/docketship.yml` on its default branch, in milliseconds. A PR cannot raise its own limit through the file. An absent,
 * unreadable or invalid file, or one with no `item_limit`, gives null.
 */
export async function repoItemLimitMs(io: Pick<DoneCheckIo, 'gh'>, repo: string, signal?: AbortSignal): Promise<number | null> {
  const gh: Pick<GitHubPort, 'run'> = { run: (args, runOpts) => io.gh.run(args, { ...runOpts, timeoutMs: GH_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) }) }
  try {
    const limit = (await readRepoFile(repo, null, gh, 0)).policy?.done_check?.item_limit
    return limit === undefined ? null : Number.parseInt(limit, 10) * 60_000
  } catch (error: unknown) {
    if (signal?.aborted === true) throw error
    return null
  }
}

export async function runDoneCheck(argv: string[], io: DoneCheckIo, opts: { signal?: AbortSignal } = {}): Promise<number> {
  return (await executeDoneCheck(argv, io, opts)).code
}

/**
 * Runs a PR's Done-when `cmd:` items. Head-sha mode (default) runs at the PR's head; `--at <sha>` (#1145) runs at a merge
 * commit, substituting `<merge sha>`, and checks passed items off under `## Handoff` on each closing issue. `comment: false`
 * skips the PR comment (the post-merge orchestrator posts its own comment on escalation).
 * docketship#2559: `signal` aborts the run. The command in flight and what it started are killed, the scratch worktree is removed, no status or comment is posted, and the run rejects with the signal's reason.
 */
export async function executeDoneCheck(argv: string[], io: DoneCheckIo, opts: { comment?: boolean; signal?: AbortSignal } = {}): Promise<DoneCheckRun> {
  const atIndex = argv.indexOf('--at')
  const atSha = atIndex === -1 ? undefined : argv[atIndex + 1]
  const expectIndex = argv.indexOf('--expect-sha')
  const expectSha = expectIndex === -1 ? undefined : argv[expectIndex + 1]
  const withoutExpect = expectIndex === -1 ? argv : argv.filter((_, i) => i !== expectIndex && i !== expectIndex + 1)
  const atAt = withoutExpect.indexOf('--at')
  const withoutAt = atAt === -1 ? withoutExpect : withoutExpect.filter((_, i) => i !== atAt && i !== atAt + 1)
  if ((atIndex !== -1 && (atSha === undefined || !/^[0-9a-f]{40}$/.test(atSha))) || (expectIndex !== -1 && (expectSha === undefined || !/^[0-9a-f]{40}$/.test(expectSha)))) {
    io.err(USAGE)
    return { code: 2, outcome: null }
  }
  const dirAt = withoutAt.indexOf('--repo-dir')
  const withoutDir = dirAt === -1 ? withoutAt : withoutAt.filter((_, i) => i !== dirAt && i !== dirAt + 1)
  const limitAt = withoutDir.indexOf('--item-timeout')
  const flagTimeoutMs = limitAt === -1 ? undefined : itemTimeoutOf(withoutDir[limitAt + 1])
  if (flagTimeoutMs === null) {
    io.err(USAGE)
    return { code: 2, outcome: null }
  }
  const args = limitAt === -1 ? withoutDir : withoutDir.filter((_, i) => i !== limitAt && i !== limitAt + 1)
  const positional = args.filter((a) => !a.startsWith('--'))
  const [repo, prText] = positional
  if (repo === undefined || !/^[^/\s]+\/[^/\s]+$/.test(repo) || prText === undefined || !/^\d+$/.test(prText)) {
    io.err(USAGE)
    return { code: 2, outcome: null }
  }
  const pr = Number(prText)
  if (atSha !== undefined) return runAtMergeCommit(repo, pr, atSha, io, { ...opts, flagTimeoutMs })
  const view = PrSchema.parse(JSON.parse((await ghRead(io, ['pr', 'view', String(pr), '--repo', repo, '--json', 'headRefOid,headRefName,body,closingIssuesReferences'], opts.signal)).stdout))
  const sha = view.headRefOid
  if (expectSha !== undefined && sha !== expectSha) {
    io.err(`PR #${pr} in ${repo} head is ${sha.slice(0, 7)}, not ${expectSha.slice(0, 7)}; nothing run\n`)
    return { code: 1, outcome: null, shaMismatch: sha }
  }
  const closing = sameRepoNumbers(view.closingIssuesReferences, repo)
  const story = storyNumberOfBranch(view.headRefName)
  if (story !== null && closing.length === 0 && (await losesStory(io, repo, story, view.body ?? '', opts.signal))) return refuseMissingLine(io, repo, pr, sha, story, opts)
  const isFlux = fluxRepoReader(io, repo, opts.signal)
  const read = await readItems(io, repo, pr, closing, opts.signal)
  if ('untrusted' in read) return refuseUntrusted(io, repo, pr, sha, read.untrusted, read.actors, opts)
  const { bodies, items, ownerOpen } = read
  if (items.length === 0) {
    if (opts.comment !== false) await commentSkippedCmdLines(io, repo, pr, sha, bodies, opts.signal)
    const clearedDoneWhen = await clearStaleFailure(io, repo, sha, opts.signal)
    const clearedJourneys = await clearStaleJourneys(io, repo, sha, isFlux, opts.signal)
    const liftedHold = await liftUntrustedHold(io, repo, { number: pr, sha, closing }, opts.signal)
    if (clearedDoneWhen || clearedJourneys || liftedHold) return { code: 0, outcome: null, noItems: true }
    io.err(`no cmd: or journey: Done-when items for ${repo}#${pr} at ${sha.slice(0, 7)}; no status posted\n`)
    return { code: 1, outcome: null, noItems: true }
  }

  const { ms: itemTimeoutMs, note: limitNote } = resolveItemLimit(flagTimeoutMs, view.body, flagTimeoutMs === undefined ? await repoItemLimitMs(io, repo, opts.signal) : null)
  opts.signal?.throwIfAborted()
  const checkout = await io.checkout(pr, sha, opts.signal)
  try {
    const ran = await runItemsInCheckout(items, { repo, pr, sha, isFlux }, checkout, io, null, () => hasDoneWhenStatus(io, repo, sha, opts.signal), itemTimeoutMs, opts.signal)
    if ('nodeMissing' in ran) return holdForMissingNode(io, repo, pr, sha, ran.nodeMissing)
    const { results, nodeNote } = ran
    const passed = allPassed(results)
    const comment = commentBody(sha, nodeNote, results, limitNote)
    await ghRead(io, ['api', `repos/${repo}/statuses/${sha}`, '-f', `state=${passed ? 'success' : 'failure'}`, '-f', `context=${DONE_CHECK_CONTEXT}`, '-f', `description=${statusDescription(results, ownerOpen)}`], opts.signal)
    await postJourneysStatus(io, repo, sha, results, isFlux, opts.signal)
    if (opts.comment !== false) await postDoneCheckComment(io, repo, pr, comment, opts.signal)
    if (opts.comment !== false) await commentNotACommand(io, repo, closing, sha, items, results, opts.signal)
    if (opts.comment !== false) await commentSkippedCmdLines(io, repo, pr, sha, bodies, opts.signal)
    io.out(comment)
    io.out(`${DONE_CHECK_CONTEXT} ${passed ? 'success' : 'failure'} at ${sha}\n`)
    return { code: passed ? 0 : 1, outcome: { sha, results, nodeNote, comment, closingIssueNumbers: closing } }
  } finally {
    await checkout.cleanup()
  }
}

/** docketship#168: what a dry run of one story's Done-when found. `untrusted`: the body's author or editor is not trusted, so no command ran. `ran`: `results` is empty when the story has no `cmd:` item. */
export type StoryDryRun =
  | { kind: 'untrusted'; refs: string[] }
  | { kind: 'ran'; results: ItemResult[]; ownerOpen: string[]; bodies: string[]; journeys: number }

/**
 * docketship#168: runs the `cmd:` items of story `story.number` in `story.repo` at commit `sha` of the checkout `io.checkoutAt` makes, which need not be the story's own repo
 * (`story move` runs a story of the old tracker against the new tracker's `develop`). `<merge sha>` reads `sha`. It posts no status, comment or body edit, and it runs nothing
 * from a body the trust rules of a PR run refuse. `journey:` items are counted, not run.
 */
export async function dryRunStory(io: DoneCheckIo, story: { repo: string; number: number }, sha: string, opts: { signal?: AbortSignal } = {}): Promise<StoryDryRun> {
  const read = await readItems(io, story.repo, story.number, [story.number], opts.signal)
  if ('untrusted' in read) return { kind: 'untrusted', refs: read.untrusted }
  const cmds = read.items.filter((item) => item.tag === 'cmd')
  const journeys = read.items.length - cmds.length
  const found = { ownerOpen: read.ownerOpen, bodies: read.bodies, journeys }
  if (cmds.length === 0) return { kind: 'ran', results: [], ...found }
  if (io.checkoutAt === undefined) throw new Error('a story dry run needs a checkout of the commit (io.checkoutAt)')
  const checkout = await io.checkoutAt(sha, opts.signal)
  try {
    const ran = await runItemsInCheckout(cmds, { repo: story.repo, pr: story.number, sha, isFlux: async () => false }, checkout, io, sha, async () => false, ITEM_TIMEOUT_MS, opts.signal)
    if ('nodeMissing' in ran) throw new Error(ran.nodeMissing)
    return { kind: 'ran', results: ran.results, ...found }
  } finally {
    await checkout.cleanup()
  }
}

/** docketship#4331: true when the newest `docketship/done-when` status on the commit is `pending` with exactly `description`. A read that fails reads as false, so the comment posts as before. */
async function hasPendingStatus(io: DoneCheckIo, repo: string, sha: string, description: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const held = await heldStatus(io, repo, sha, DONE_CHECK_CONTEXT, signal)
    return held?.state === 'pending' && held.description === description
  } catch (error) {
    if (signal?.aborted === true) throw error
    return false
  }
}

/** docketship#4158: true when the commit already carries a `docketship/done-when` status (the newest per context, as the combined status lists it). */
async function hasDoneWhenStatus(io: DoneCheckIo, repo: string, sha: string, signal?: AbortSignal): Promise<boolean> {
  const out = (await ghRead(io, ['api', `repos/${repo}/commits/${sha}/status`, '-q', `[.statuses[] | select(.context == "${DONE_CHECK_CONTEXT}")] | length`], signal)).stdout.trim()
  return Number(out) > 0
}

/**
 * docketship#4158: a machine without the `.nvmrc` Node can run no item, and its all-unrunnable failure would replace the result an earlier run
 * posted on this commit (the hub skips a head that already has a status, so the red result stayed). The run posts no status and no comment,
 * prints why on stderr and exits 1.
 */
function holdForMissingNode(io: DoneCheckIo, repo: string, pr: number, sha: string, nodeMissing: string): DoneCheckRun {
  io.err(`${nodeMissing}; ${DONE_CHECK_CONTEXT} already has a status at ${sha.slice(0, 7)} on ${repo}#${pr}, so this run posted nothing\n`)
  return { code: 1, outcome: null }
}

const UNTRUSTED_PREFIX = `${UNTRUSTED_BODY_VALUE}: `
/** GitHub's limit on a commit status description. A description this long may have lost part of its list. */
const STATUS_DESCRIPTION_LIMIT = 140

/** docketship#4278: the refs a `pending` `untrusted body` `docketship/done-when` status on the commit names, and whether the list is whole; null without such a status. */
async function untrustedStatusOf(io: Pick<DoneCheckIo, 'gh'>, repo: string, sha: string, signal?: AbortSignal): Promise<{ refs: string[]; whole: boolean } | null> {
  const held = await heldStatus(io, repo, sha, DONE_CHECK_CONTEXT, signal)
  if (held?.state !== 'pending' || held.description?.startsWith(UNTRUSTED_PREFIX) !== true) return null
  return { refs: held.description.slice(UNTRUSTED_PREFIX.length).split(', '), whole: held.description.length < STATUS_DESCRIPTION_LIMIT }
}

/** docketship#4278: a commit status stays until another replaces it, so lifting an `untrusted body` hold takes a `success` status. */
async function releaseUntrustedHold(io: Pick<DoneCheckIo, 'gh'>, repo: string, sha: string, signal?: AbortSignal): Promise<void> {
  await ghRead(io, ['api', `repos/${repo}/statuses/${sha}`, '-f', 'state=success', '-f', `context=${DONE_CHECK_CONTEXT}`, '-f', 'description=no cmd: or journey: item to run'], signal)
}

/** docketship#4278: replaces the head's pending `untrusted body` status with `success` when `judgeUntrustedHold` finds nothing to run. True when it did. */
async function liftUntrustedHold(io: DoneCheckIo, repo: string, pr: { number: number; sha: string; closing: number[] }, signal?: AbortSignal): Promise<boolean> {
  const held = await judgeUntrustedHold(io, repo, pr, signal)
  if (held.kind !== 'nothing-to-run') return false
  await held.release()
  io.out(`${DONE_CHECK_CONTEXT} success at ${pr.sha}\n`)
  return true
}

/**
 * docketship#4278: what to make of a PR whose head may hold an `untrusted body` status, without running an item. The status is read before the bodies.
 * `nothing-to-run` needs more than a read with no item: every body the status names is still read, and none of them ever held an item. A trusted author's body reads
 * as trusted once an untrusted editor has removed its item lines, and a relinked PR no longer reads the body that was refused; both are `unproven` and keep the status.
 */
export async function judgeUntrustedHold(io: Pick<DoneCheckIo, 'gh'>, repo: string, pr: { number: number; sha: string; closing: number[] }, signal?: AbortSignal): Promise<{ kind: 'not-held' | 'untrusted' | 'has-items' | 'unproven' } | { kind: 'nothing-to-run'; release(): Promise<void> }> {
  const held = await untrustedStatusOf(io, repo, pr.sha, signal)
  if (held === null) return { kind: 'not-held' }
  const read = await readItems(io, repo, pr.number, pr.closing, signal)
  if ('untrusted' in read) return { kind: 'untrusted' }
  if (read.items.length > 0) return { kind: 'has-items' }
  const allRead = held.whole && held.refs.every((ref) => read.sources.some((source) => source.ref === ref))
  if (!allRead || !read.sources.every(neverHeldAnItem)) return { kind: 'unproven' }
  return { kind: 'nothing-to-run', release: () => releaseUntrustedHold(io, repo, pr.sha, signal) }
}

const COMMAND_NOT_FOUND_REASON = /^command not found: (.+)$/

/** #3484: the marker that makes the not-a-command comment once per head sha on an issue. */
export const notACommandMarker = (sha: string): string => `<!-- docketship:cmd-not-a-command sha=${sha} -->`

/**
 * #3484: an item that exits 127 names a word the shell cannot run, so the story's `cmd:` line is the defect, not the PR's code. Posts the
 * `Done-when cmd item N runs \`X\`, which is not a command` message on each closing issue, once per head sha, so the story shows it where its
 * author reads (docketship#3448's `GET` line held a merge with the cause only in a PR comment). A run with no such item posts nothing.
 */
async function commentNotACommand(io: DoneCheckIo, repo: string, issues: number[], sha: string, items: DoneCheckItem[], results: ItemResult[], signal?: AbortSignal): Promise<void> {
  const messages = results.flatMap((r) => {
    const word = r.item.tag === 'cmd' && r.status === 'unrunnable' ? COMMAND_NOT_FOUND_REASON.exec(r.reason ?? '')?.[1] : undefined
    return word === undefined ? [] : [cmdWordMessage(items.indexOf(r.item) + 1, word)]
  })
  if (messages.length === 0) return
  const marker = notACommandMarker(sha)
  for (const number of issues) {
    const seen = await ghRead(io, ['api', `repos/${repo}/issues/${number}/comments`, '--paginate', '--jq', '.[].body'], signal)
    if (seen.stdout.includes(marker)) continue
    const body = `${marker}\n${messages.join('\n')}\n\ndone-check ran it at \`${sha}\` and the shell answered \`command not found\`. Rewrite the line as a runnable command. For a docketship story's check of the live hub, write the item as ${VERIFY_LIVE_ITEM}, plus a plain bullet for an observation.\n`
    await ghWrite(io, repo, ['issue', 'comment', String(number), '--repo', repo, '--body', body], signal)
  }
}

/** docketship#4308: the marker that makes the skipped-line comment once per head sha on a PR. */
export const skippedCmdLineMarker = (sha: string): string => `<!-- docketship:cmd-line-skipped sha=${sha} -->`

/**
 * docketship#4308: a plain `- cmd:` line the parser skips (#4265) runs nothing, so the PR's status can read green with that line unchecked. Posts one
 * PR comment per head sha that quotes each skipped line from the closing issues' (or the PR's own) bodies. It runs no line and changes no status. A body
 * with no skipped line posts nothing.
 */
async function commentSkippedCmdLines(io: DoneCheckIo, repo: string, pr: number, sha: string, bodies: string[], signal?: AbortSignal): Promise<void> {
  const lines = [...new Set(bodies.flatMap((body) => unreadCmdLineFindings(body).map((f) => f.line)))]
  if (lines.length === 0) return
  const marker = skippedCmdLineMarker(sha)
  const seen = await ghRead(io, ['api', `repos/${repo}/issues/${pr}/comments`, '--paginate', '--jq', '.[].body'], signal)
  if (seen.stdout.includes(marker)) return
  const body = `${marker}\ndocketship done-check at \`${sha}\` skipped ${lines.length === 1 ? 'this Done-when line' : `these ${lines.length} Done-when lines`} and ran nothing for ${lines.length === 1 ? 'it' : 'them'}:\n\n${lines.map((l) => `- \`${l}\``).join('\n')}\n\nA plain \`- cmd:\` bullet runs only when a program command in backticks comes right after the tag and no command in it changes cloud infrastructure. The \`${DONE_CHECK_CONTEXT}\` status does not count the line.\n`
  await ghWrite(io, repo, ['pr', 'comment', String(pr), '--repo', repo, '--body', body], signal)
}

/** The fields of an issue or a PR that decide whether its body is trusted. Both types carry them. */
const SOURCE_FIELDS = 'body author{login __typename} authorAssociation userContentEdits(first:100){pageInfo{hasNextPage} nodes{createdAt editedAt editor{login __typename} diff}}'
const SOURCE_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issueOrPullRequest(number:$number){... on Issue{${SOURCE_FIELDS}} ... on PullRequest{${SOURCE_FIELDS}}}}}`

const ActorSchema = z.object({ login: z.string(), __typename: z.string() })
const SourceSchema = z.object({
  data: z.object({
    repository: z.object({
      issueOrPullRequest: z
        .object({
          body: z.string().nullable(),
          author: ActorSchema.nullable(),
          authorAssociation: z.string(),
          userContentEdits: z
            .object({
              pageInfo: z.object({ hasNextPage: z.boolean() }),
              nodes: z.array(z.object({ createdAt: z.string(), editedAt: z.string(), editor: ActorSchema.nullable(), diff: z.string().nullable().optional() }).nullable()),
            })
            .nullable(),
        })
        .nullable(),
    }),
  }),
})

interface BodySource {
  /** `#7` for an issue, `PR #9` for the PR's own body. */
  ref: string
  body: string
  author: z.infer<typeof ActorSchema> | null
  association: string
  /**
   * The editor of the newest edit the docketship App did not make: absent when there is none (never edited, or only by the App),
   * null for a deleted account or when GitHub holds edits older than the ones read and every one read is the App's.
   */
  lastEditor?: z.infer<typeof ActorSchema> | null
  /**
   * docketship#4242: the body as each edit left it, oldest first, with each editor as an id into `editors`. Absent when the body was never edited, when an edit carries no
   * snapshot, or when the newest snapshot is not the body: the newest editor then decides.
   */
  versions?: BodyVersion[]
  editors?: Map<string, z.infer<typeof ActorSchema> | null>
  /**
   * docketship#4278: every snapshot of the body, none when it was never edited, with the App's edits counted. Absent when the history cannot be read whole: GitHub holds a further
   * page, an entry cannot be read or has no snapshot, or the newest snapshot is not the body.
   */
  history?: string[]
}

const DELETED_EDITOR = 'deleted'
const editorId = (editor: z.infer<typeof ActorSchema> | null): string => (editor === null ? DELETED_EDITOR : `${editor.__typename}:${editor.login.toLowerCase()}`)

/**
 * docketship#4234: a thread writes its `## Handoff` and `## RESUME` through the docketship App, so the App is the newest editor of a story body the owner wrote. GraphQL reads its login as `docketship`, REST as `docketship[bot]`; both are type `Bot`.
 * docketship#4240: when the newest editor decides, an App edit keeps whatever an earlier edit put in the body, so it is passed over and vouches for no one.
 */
const isDocketshipApp = (editor: z.infer<typeof ActorSchema>): boolean => isDocketshipAppLogin(editor.login, editor.__typename === 'Bot')

/** One GraphQL read of a body with its author and edit history, so the body that is checked for trust is the body that is parsed. Rejects when the answer is not a readable issue or PR. */
async function readSource(io: Pick<DoneCheckIo, 'gh'>, repo: string, number: number, ref: string, signal?: AbortSignal): Promise<BodySource> {
  const [owner = '', name = ''] = repo.split('/')
  const out = await ghRead(io, ['api', 'graphql', '-f', `query=${SOURCE_QUERY}`, '-F', `owner=${owner}`, '-F', `name=${name}`, '-F', `number=${number}`], signal)
  const parsed = SourceSchema.safeParse(JSON.parse(out.stdout))
  const found = parsed.success ? parsed.data.data.repository.issueOrPullRequest : null
  if (found === null) throw new Error(`gh api graphql: ${repo}#${number} is not a readable issue or PR`)
  const edits = (found.userContentEdits?.nodes ?? []).filter((edit): edit is NonNullable<typeof edit> => edit !== null)
  const body = (found.body ?? '').replace(/\r\n|\r/g, '\n')
  // docketship#4240: the newest editor that counts is the newest the docketship App did not make, by `editedAt` (GitHub records the creation entry at the first edit, so it shares a `createdAt`).
  const others = edits.filter((edit) => edit.editor === null || !isDocketshipApp(edit.editor))
  const newest = others.reduce<(typeof edits)[number] | undefined>((best, edit) => (best === undefined || edit.editedAt > best.editedAt ? edit : best), undefined)
  // The read is GitHub's newest 100. With older edits unread and only App edits among those, the editor that counts is unknown.
  const unread = found.userContentEdits?.pageInfo.hasNextPage === true ? null : undefined
  const lastEditor = newest === undefined ? unread : newest.editor
  const source: BodySource = { ref, body, author: found.author, association: found.authorAssociation, ...(lastEditor === undefined ? {} : { lastEditor }) }
  // The API lists the newest edit first; sort stably by time, then reverse, so two edits in the same second keep their order.
  const oldestFirst = [...edits].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0)).reverse()
  const snapshots = oldestFirst.map((edit) => edit.diff?.replace(/\r\n|\r/g, '\n'))
  const newestSnapshot = snapshots[snapshots.length - 1]
  if (found.userContentEdits?.pageInfo.hasNextPage === false && found.userContentEdits.nodes.length === 0) source.history = []
  // docketship#4240: with older edits unread, the oldest snapshot read is not the body's first version, so it names no writer; the newest editor that is not the App decides.
  if (oldestFirst.length === 0 || unread === null || snapshots.some((snapshot) => snapshot === undefined || snapshot === null) || newestSnapshot?.trimEnd() !== body.trimEnd()) return source
  source.versions = oldestFirst.map((edit, i) => ({ body: snapshots[i] ?? '', editor: editorId(edit.editor) }))
  source.editors = new Map(oldestFirst.map((edit) => [editorId(edit.editor), edit.editor]))
  if (found.userContentEdits?.nodes.length === edits.length) source.history = source.versions.map((version) => version.body)
  return source
}

/** Whether one editor may have written a body line: the author, the repo owner, a `trusted_authors` login, the docketship App, or a user `gh api repos/<repo>/collaborators/<login>` confirms. A deleted account, a bot not listed and a failed lookup are not. */
async function isEditorTrusted(io: Pick<DoneCheckIo, 'gh'>, repo: string, author: BodySource['author'], editor: z.infer<typeof ActorSchema> | null, list: readonly string[], signal?: AbortSignal): Promise<boolean> {
  if (editor === null) return false
  if (editor.login.toLowerCase() === author?.login.toLowerCase() || isTrustedLogin(editor.login, undefined, repo, list)) return true
  if (isDocketshipApp(editor)) return true
  if (editor.__typename !== 'User') return false
  try {
    await ghRead(io, ['api', `repos/${repo}/collaborators/${encodeURIComponent(editor.login)}`], signal)
    return true
  } catch (error) {
    if (signal?.aborted === true) throw error
    return false
  }
}

/**
 * docketship#4243: a `Bot` author counts only through a `trusted_authors` entry. The docketship App's login is `docketship`, which is also the name of the org that owns docketship/docketship,
 * so the owner-name rule in `isTrustedLogin` trusted a body the App wrote. A `User` author keeps every rule of `isTrustedLogin`.
 */
function isTrustedAuthor(source: BodySource, repo: string, list: readonly string[]): boolean {
  const author = source.author
  if (author?.__typename === 'Bot') return list.some((login) => login.toLowerCase() === author.login.toLowerCase())
  return isTrustedLogin(author?.login ?? null, source.association, repo, list)
}

/**
 * Whether the body may supply Done-when items (docketship#3289's rule, narrowed by docketship#4242). The author must pass `isTrustedAuthor`: the repo owner, a `trusted_authors` login, or an OWNER, MEMBER or COLLABORATOR, and a `Bot` only as a `trusted_authors` login.
 * An editor other than the author carries no association in this read, so `isEditorTrusted` decides each one.
 * With each edit's snapshot, the editors that matter are those who wrote the `cmd:` and `journey:` lines the body holds now: a later trusted write that leaves such a line alone does not vouch for it.
 * Without snapshots, the newest editor decides. A body that holds no such line is judged by the editors who removed them (docketship#4376).
 * Returns null for a trusted body, else the first login that failed and the role it failed in (docketship#4264); a null login is a deleted account.
 */
async function untrustedActor(io: Pick<DoneCheckIo, 'gh'>, repo: string, source: BodySource, trusted: () => Promise<readonly string[]>, signal?: AbortSignal): Promise<UntrustedActor | null> {
  const list = await trusted()
  if (!isTrustedAuthor(source, repo, list)) return { role: 'author', login: source.author?.login ?? null }
  if (source.lastEditor === undefined) return null
  const known = new Map<string, Promise<boolean>>()
  const editorTrusted = (id: string, editor: z.infer<typeof ActorSchema> | null): Promise<boolean> => {
    const held = known.get(id) ?? isEditorTrusted(io, repo, source.author, editor, list, signal)
    known.set(id, held)
    return held
  }
  const refused = (editor: z.infer<typeof ActorSchema> | null): UntrustedActor => ({ role: 'editor', login: editor?.login ?? null })
  if (source.versions === undefined || source.editors === undefined) return (await editorTrusted(editorId(source.lastEditor), source.lastEditor)) ? null : refused(source.lastEditor)
  const editorsOf = lineEditors(source.versions)
  const items = scanDoneWhenItems(source.body)
  for (const { line } of items) {
    const writers = editorsOf(line)
    if (writers.length === 0) return refused(source.lastEditor)
    for (const id of writers) if (!(await editorTrusted(id, source.editors.get(id) ?? null))) return refused(source.editors.get(id) ?? null)
  }
  // docketship#4376: with no item line left there is no writer to judge, so whoever removed the items decides. An untrusted editor that deleted them leaves the body refused.
  if (items.length === 0) {
    const removers = removalEditors(source.versions, (body) => scanDoneWhenItems(body).map((item) => item.line))
    for (const id of removers) if (!(await editorTrusted(id, source.editors.get(id) ?? null))) return refused(source.editors.get(id) ?? null)
  }
  return null
}

/** docketship#4264: `author \`login\``, `editor \`login\``, or the role alone for a deleted account. */
function describeActor(actor: UntrustedActor | undefined): string {
  if (actor === undefined) return 'unknown'
  return actor.login === null ? `${actor.role}, a deleted account` : `${actor.role} \`${actor.login}\``
}

/** docketship#4264: the login that failed the trust rule on a body, and whether it wrote the body (`author`) or edited it (`editor`). A null login is a deleted account. */
interface UntrustedActor {
  role: 'author' | 'editor'
  login: string | null
}

/** docketship#4278: whether no version of the body held a `cmd:` or `journey:` item, so no edit can have removed one. False when the history cannot be read whole. */
function neverHeldAnItem(source: BodySource): boolean {
  return source.history !== undefined && [source.body, ...source.history].every((body) => scanDoneWhenItems(body).length === 0)
}

/**
 * docketship#112: whether `repo` is a flux repo, whose `journey:` items run through its own `scripts/flux-ctl`. True when `FLUX_JOURNEY_REPOS` holds it or `journeys.flux_ctl_repos` in the
 * repo's `.github/docketship.yml` on its default branch names it (any case, as GitHub reads names). A PR cannot add its repo to that file for its own run. The file is read once per run;
 * an absent or unreadable file names no repo.
 */
export function fluxRepoReader(io: Pick<DoneCheckIo, 'gh'>, repo: string, signal?: AbortSignal): () => Promise<boolean> {
  let held: Promise<boolean> | undefined
  const gh: Pick<GitHubPort, 'run'> = { run: (args, runOpts) => io.gh.run(args, { ...runOpts, timeoutMs: GH_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) }) }
  const lower = repo.toLowerCase()
  return () => (held ??= FLUX_JOURNEY_REPOS.has(repo)
    ? Promise.resolve(true)
    : readRepoFile(repo, null, gh, 0).then(
        (file) => (file.policy?.journeys?.flux_ctl_repos ?? []).some((named) => named.toLowerCase() === lower),
        (error: unknown) => {
          if (signal?.aborted === true) throw error
          return false
        },
      ))
}

/** The `trusted_authors` of the repo's `.github/docketship.yml` on its default branch, read once per run. A PR cannot add itself to it; an unreadable or invalid file adds no trust. */
function trustedAuthorsReader(io: Pick<DoneCheckIo, 'gh'>, repo: string, signal?: AbortSignal): () => Promise<readonly string[]> {
  let held: Promise<readonly string[]> | undefined
  const gh: Pick<GitHubPort, 'run'> = { run: (args, runOpts) => io.gh.run(args, { ...runOpts, timeoutMs: GH_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) }) }
  return () => (held ??= readRepoFile(repo, null, gh, 0).then(
    (file) => file.policy?.trusted_authors ?? [],
    (error: unknown) => {
      if (signal?.aborted === true) throw error
      return []
    },
  ))
}

/**
 * The bodies the Done-when items come from (each closing issue's, else the PR's own) and the items in them, or the refs of the bodies a trusted login did not write and last edit.
 * One untrusted source stops the whole run, so a status never reads green for a partial check. docketship#4278: an untrusted body that `neverHeldAnItem` leaves no part of the
 * check out, so it stops nothing; it reads as empty here, which keeps its text out of the status and its body unpatched.
 */
/** docketship#167: the looks-done dry run reads a story's items through the same trust check as a done-check run. */
export async function readItems(io: Pick<DoneCheckIo, 'gh'>, repo: string, pr: number, closing: number[], signal?: AbortSignal): Promise<{ sources: BodySource[]; bodies: string[]; items: DoneCheckItem[]; ownerOpen: string[] } | { untrusted: string[]; actors: UntrustedActor[] }> {
  const sources: BodySource[] = []
  const numbers = closing.length > 0 ? closing : [pr]
  for (const number of closing) sources.push(await readSource(io, repo, number, `#${number}`, signal))
  if (sources.length === 0) sources.push(await readSource(io, repo, pr, `PR #${pr}`, signal))
  const trusted = trustedAuthorsReader(io, repo, signal)
  const untrusted: string[] = []
  const actors: UntrustedActor[] = []
  const bodies: string[] = []
  for (const source of sources) {
    const actor = await untrustedActor(io, repo, source, trusted, signal)
    if (actor === null) bodies.push(source.body)
    else if (neverHeldAnItem(source)) bodies.push('')
    else {
      untrusted.push(source.ref)
      actors.push(actor)
    }
  }
  if (untrusted.length > 0) return { untrusted, actors }
  const items: DoneCheckItem[] = []
  for (const body of bodies) {
    for (const item of parseDoneCheckItems(body)) if (!items.some((seen) => seen.text === item.text)) items.push(item)
  }
  const ownerOpen: string[] = []
  for (const [i, body] of bodies.entries()) {
    const owned = ownerDoneWhenItems(normalizeIssueBody(stripAcceptedMarkerLines(body)))
    if (owned.length === 0) continue
    // The accepted marker lives in a comment on the issue (docketship#903), so the comments are read only when an owner item exists.
    const comments = (await ghRead(io, ['api', `repos/${repo}/issues/${numbers[i] ?? pr}/comments`, '--paginate', '-q', '.[].body'], signal)).stdout
    for (const item of owned) {
      // The accepted marker is keyed by the item's full text, which runs to the end of the body for the last item; the description names its first line.
      const line = item.text.split('\n')[0]?.trim() ?? ''
      if (!isReviewItemAccepted(body, item, [comments]) && line !== '' && !ownerOpen.includes(line)) ownerOpen.push(line)
    }
  }
  return { sources, bodies, items, ownerOpen }
}

const MISSING_LINE_RE = /^no `Closes #\d+` line in the PR body/
const missingLineDescription = (story: number): string => `no \`Closes #${story}\` line in the PR body: add it, or \`Refs #${story}\` if the story stays open`
const NOT_FOUND_RE = /HTTP 404/
const StoryIssueSchema = z.object({ state: z.string(), pull_request: z.unknown().optional() })

/**
 * docketship#4700: whether merging a PR with no closing reference would leave its branch's story open without anyone having said so: the body holds no closing keyword for `story`
 * (GitHub lists no reference for a PR into a branch other than the default one) and no `Refs` or `Part of` line that names it, and `story` is an open issue of the repo.
 * The issue is read last, so a PR that links its story costs no call. A number with no issue reads false; any other failed read fails the run.
 */
async function losesStory(io: DoneCheckIo, repo: string, story: number, body: string, signal?: AbortSignal): Promise<boolean> {
  if (closingIssuesFromBody(body, repo).includes(story) || bodyLinksIssueOpen(body, repo, story)) return false
  let out: string
  try {
    out = (await ghRead(io, ['api', `repos/${repo}/issues/${story}`], signal)).stdout
  } catch (error) {
    // `ghPort` throws a `GhError` whose message is gh's stderr.
    if (NOT_FOUND_RE.test(errorMessage(error))) return false
    throw error
  }
  const issue = StoryIssueSchema.parse(JSON.parse(out))
  return issue.state === 'open' && issue.pull_request === undefined
}

/**
 * docketship#4700: posts `docketship/done-when` as `failure`, which holds the merge and shows the row red, and one comment that says how to clear it. No item runs: the status
 * must not read green while the story would stay open. The App's body edit starts no rerun at this head, so the comment names the command.
 */
async function refuseMissingLine(io: DoneCheckIo, repo: string, pr: number, sha: string, story: number, opts: { comment?: boolean; signal?: AbortSignal }): Promise<DoneCheckRun> {
  const description = missingLineDescription(story)
  await ghRead(io, ['api', `repos/${repo}/statuses/${sha}`, '-f', 'state=failure', '-f', `context=${DONE_CHECK_CONTEXT}`, '-f', `description=${description}`], opts.signal)
  const comment = `docketship done-check at \`${sha}\` ran no command.\n\n- [ ] **fail**: ${description}\n\nThe branch names story #${story}, which is open. Merged as it is, this PR leaves #${story} open and runs none of its \`cmd:\` items at the merge commit. Add \`Closes #${story}\` on its own line to the PR body when the PR finishes the story, or \`Refs #${story}\` when the story stays open. Then run \`docketship done-check ${repo} ${pr}\`, or push a commit: a body edit alone leaves this status red.\n`
  if (opts.comment !== false) await postDoneCheckComment(io, repo, pr, comment, opts.signal)
  io.out(comment)
  io.out(`${DONE_CHECK_CONTEXT} failure at ${sha}\n`)
  return { code: 1, outcome: null }
}

/** The opening of `statusDescription` and of `postJourneysStatus`'s text: the description of a status an item run posted. */
const ITEM_RUN_RE = /^\d+ passed, \d+ failed, \d+ unrunnable /
const HeldStatusSchema = z.object({ state: z.string(), description: z.string().nullable() })

/**
 * docketship#4700, #4789: a run with no item has no result of its own, so a `failure` an earlier run left at `sha` is replaced here: the missing-line one, or an item run's once the
 * bodies hold no item. True when it was. No status, any other state and a `failure` worded otherwise stay.
 */
async function clearStaleFailure(io: DoneCheckIo, repo: string, sha: string, signal?: AbortSignal): Promise<boolean> {
  const held = await heldStatus(io, repo, sha, DONE_CHECK_CONTEXT, signal)
  if (held === null || held.state !== 'failure' || held.description === null) return false
  const description = MISSING_LINE_RE.test(held.description)
    ? 'the missing story line is resolved; no cmd: or journey: items'
    : ITEM_RUN_RE.test(held.description)
      ? 'no cmd: or journey: item is left to run; the earlier failure no longer applies'
      : null
  if (description === null) return false
  await postSuccess(io, repo, sha, DONE_CHECK_CONTEXT, description, signal)
  return true
}

/** docketship#4815: the states of a status done-check posts that GitHub's rollup reads as failed. */
const RED_JOURNEYS_STATES: ReadonlySet<string> = new Set(['failure', 'error'])

/**
 * docketship#4815: a run with no `journey:` item posts no journey result, so a red `docketship/journeys` that an earlier run left at `sha` is replaced here. True when it was. Only a flux
 * repo's head is read. No status, a success and a status worded otherwise stay.
 */
async function clearStaleJourneys(io: DoneCheckIo, repo: string, sha: string, isFlux: () => Promise<boolean>, signal?: AbortSignal): Promise<boolean> {
  if (!(await isFlux())) return false
  const held = await heldStatus(io, repo, sha, JOURNEYS_CONTEXT, signal)
  if (held === null || !RED_JOURNEYS_STATES.has(held.state) || !ITEM_RUN_RE.test(held.description ?? '')) return false
  await postSuccess(io, repo, sha, JOURNEYS_CONTEXT, 'no journey: item is left to run; the earlier result no longer applies', signal)
  return true
}

/** The newest status of `context` at `sha`, as the combined status lists it, or null when the commit has none. */
async function heldStatus(io: Pick<DoneCheckIo, 'gh'>, repo: string, sha: string, context: string, signal?: AbortSignal): Promise<z.infer<typeof HeldStatusSchema> | null> {
  const out = (await ghRead(io, ['api', `repos/${repo}/commits/${sha}/status`, '-q', `[.statuses[] | select(.context == "${context}")][0] // empty`], signal)).stdout.trim()
  return out === '' ? null : HeldStatusSchema.parse(JSON.parse(out))
}

async function postSuccess(io: DoneCheckIo, repo: string, sha: string, context: string, description: string, signal?: AbortSignal): Promise<void> {
  await ghRead(io, ['api', `repos/${repo}/statuses/${sha}`, '-f', 'state=success', '-f', `context=${context}`, '-f', `description=${description}`], signal)
  io.out(`${context} success at ${sha}\n`)
}

/**
 * Posts `docketship/done-when` as `pending` (a commit status has no neutral state, and a red one starts a Fix thread) with `untrusted body: <refs>`, and one comment naming the same refs.
 * The comment quotes nothing from the bodies; it names each ref's failing login and its role (docketship#4264). The run counts as having no items: `noItems` makes the post-merge caller treat it as finished.
 */
async function refuseUntrusted(io: DoneCheckIo, repo: string, pr: number, sha: string, refs: string[], actors: readonly UntrustedActor[], opts: { comment?: boolean; signal?: AbortSignal }): Promise<DoneCheckRun> {
  const description = `untrusted body: ${refs.join(', ')}`.slice(0, 140)
  // docketship#4264: the comment says which login failed and in which role. The status description stays refs only: `untrustedBodyBuild` and the hub read it.
  const named = refs.map((ref, i) => `${ref} (${describeActor(actors[i])})`).join(', ')
  // docketship#4331: a rerun after a build change judges the same bodies again. A commit that already carries this exact pending status gets no second PR comment.
  const repeat = await hasPendingStatus(io, repo, sha, description, opts.signal)
  await ghRead(io, ['api', `repos/${repo}/statuses/${sha}`, '-f', 'state=pending', '-f', `context=${DONE_CHECK_CONTEXT}`, '-f', `description=${description}`], opts.signal)
  const comment = `docketship done-check at \`${sha}\` ran no command: untrusted body: ${named}. A Done-when item runs only from a body whose author and last editor (edits by the docketship App not counted) are the repo owner, a collaborator or a \`trusted_authors\` login.\n`
  if (opts.comment !== false && !repeat) await postDoneCheckComment(io, repo, pr, comment, opts.signal)
  io.out(comment)
  io.out(`${DONE_CHECK_CONTEXT} pending at ${sha}\n`)
  return { code: 1, outcome: null, noItems: true, untrusted: true }
}

const MergedPrSchema = z.object({
  mergeCommit: z.object({ oid: z.string().regex(/^[0-9a-f]{40}$/) }).nullable(),
  body: z.string().nullable().default(''),
  closingIssuesReferences: z.array(ClosingRefSchema).default([]),
})

async function runAtMergeCommit(repo: string, pr: number, atSha: string, io: DoneCheckIo, opts: { comment?: boolean; signal?: AbortSignal; flagTimeoutMs: number | undefined }): Promise<DoneCheckRun> {
  if (io.checkoutAt === undefined) {
    io.err('done-check --at needs a checkoutAt implementation\n')
    return { code: 2, outcome: null }
  }
  const view = MergedPrSchema.parse(JSON.parse((await ghRead(io, ['pr', 'view', String(pr), '--repo', repo, '--json', 'mergeCommit,body,closingIssuesReferences'], opts.signal)).stdout))
  const sha = view.mergeCommit?.oid ?? null
  if (sha === null) {
    io.err(`PR #${pr} in ${repo} has not merged; nothing to prove at\n`)
    return { code: 1, outcome: null }
  }
  if (sha !== atSha) {
    io.err(`PR #${pr} in ${repo} merge commit is ${sha.slice(0, 7)}, not ${atSha.slice(0, 7)}; nothing run\n`)
    return { code: 1, outcome: null, shaMismatch: sha }
  }
  const closing = sameRepoNumbers(view.closingIssuesReferences, repo)
  const isFlux = fluxRepoReader(io, repo, opts.signal)
  const read = await readItems(io, repo, pr, closing, opts.signal)
  if ('untrusted' in read) return refuseUntrusted(io, repo, pr, sha, read.untrusted, read.actors, opts)
  const { bodies, items, ownerOpen } = read
  if (items.length === 0) {
    io.err(`no cmd: or journey: Done-when items for ${repo}#${pr} at ${sha.slice(0, 7)}; no status posted\n`)
    return { code: 1, outcome: null, noItems: true }
  }

  const { ms: itemTimeoutMs, note: limitNote } = resolveItemLimit(opts.flagTimeoutMs, view.body, opts.flagTimeoutMs === undefined ? await repoItemLimitMs(io, repo, opts.signal) : null)
  opts.signal?.throwIfAborted()
  const checkout = await io.checkoutAt(sha, opts.signal)
  try {
    const ran = await runItemsInCheckout(items, { repo, pr, sha, isFlux }, checkout, io, sha, () => hasDoneWhenStatus(io, repo, sha, opts.signal), itemTimeoutMs, opts.signal)
    if ('nodeMissing' in ran) return holdForMissingNode(io, repo, pr, sha, ran.nodeMissing)
    const { nodeNote } = ran
    const results = await markAwaitingDeploy(io, repo, bodies, closing, ran.results, opts.signal)
    const passed = allPassed(results)
    const awaitsDeploy = !passed && results.every((r) => r.status === 'pass' || r.status === 'after-merge' || r.status === 'awaits-deploy')
    // docketship#4643, #4780: a red run whose every red item carries the `post-deploy` mark can still be a merge that is not deployed.
    const postDeployOnly = !passed && !awaitsDeploy && results.every((r) => r.status === 'pass' || r.status === 'after-merge' || r.status === 'awaits-deploy' || r.item.postDeploy)
    const unset = unsetVariableItemsOf(results)
    const state = passed ? 'success' : awaitsDeploy ? 'pending' : 'failure'
    const comment = commentBody(sha, nodeNote, results, limitNote)
    await ghRead(io, ['api', `repos/${repo}/statuses/${sha}`, '-f', `state=${state}`, '-f', `context=${DONE_CHECK_CONTEXT}`, '-f', `description=${statusDescription(results, ownerOpen)}`], opts.signal)
    if (opts.comment !== false) await postDoneCheckComment(io, repo, pr, comment, opts.signal)
    if (passed) {
      // docketship#432: `editBody` ticks each Handoff line in the body it read last, so an edit made since the run read the story survives.
      // A body the run did not trust and found nothing to run in reads as '' in `bodies`; that story is left alone, as before.
      for (const [i, number] of closing.entries()) if ((bodies[i] ?? '') !== '') await editBody(bodyEditGh(io, repo, opts.signal), { repo, number, change: { kind: 'rewrite', apply: (body) => checkOffHandoff(body, items) } })
    }
    io.out(comment)
    io.out(`${DONE_CHECK_CONTEXT} ${state} at ${sha}\n`)
    return { code: passed ? 0 : 1, outcome: { sha, results, nodeNote, comment, closingIssueNumbers: closing }, ...(awaitsDeploy ? { awaitsDeploy: true } : {}), ...(postDeployOnly ? { postDeployOnly: true } : {}), ...(unset === null ? {} : { unsetVariableItems: unset }) }
  } finally {
    await checkout.cleanup()
  }
}

/** docketship#4797: the red items when each is `unrunnable` for an unset variable; null when none is red or another kind of result is. An `awaits-deploy` item can still pass, so it makes this null. */
function unsetVariableItemsOf(results: readonly ItemResult[]): UnsetVariableItem[] | null {
  const red = results.filter((r) => r.status !== 'pass' && r.status !== 'after-merge')
  if (red.length === 0 || !red.every((r) => r.status === 'unrunnable' && r.unsetVariable === true)) return null
  return red.map((r) => ({ item: r.item.text, reason: r.reason ?? '' }))
}

/**
 * docketship#4415: a failed `post-deploy` item waits on the deploy while a closing story that holds it has an after-merge Run step with no sent output: the owner may not have
 * deployed yet. A story's comments are read only for such a failure. `bodies` are the closing stories' bodies, in the order of `closing`.
 */
async function markAwaitingDeploy(io: DoneCheckIo, repo: string, bodies: readonly string[], closing: readonly number[], results: ItemResult[], signal?: AbortSignal): Promise<ItemResult[]> {
  const held = new Map<number, boolean>()
  const storyAwaits = async (number: number): Promise<boolean> => {
    const known = held.get(number)
    if (known !== undefined) return known
    const out = (await ghRead(io, ['api', `repos/${repo}/issues/${number}/comments`, '--paginate', '--jq', '.[].body | @json'], signal)).stdout
    const awaits = awaitsRunOutput(out.split('\n').filter((line) => line !== '').map((line) => z.string().parse(JSON.parse(line))))
    held.set(number, awaits)
    return awaits
  }
  const marked: ItemResult[] = []
  for (const result of results) {
    let waits = false
    if ((result.status === 'fail' || result.unsetVariable === true) && result.item.postDeploy) {
      for (const [i, number] of closing.entries()) {
        if (parseDoneCheckItems(bodies[i] ?? '').some((item) => item.text === result.item.text) && (await storyAwaits(number))) waits = true
      }
    }
    marked.push(waits ? { ...result, status: 'awaits-deploy', reason: `${result.reason}; the story's after-merge Run step has no pasted output, so the item waits on the deploy` } : result)
  }
  return marked
}

/** Flips `- [ ]` to `- [x]` on `## Handoff` lines that name one of the given items' commands; null when nothing changed. */
function checkOffHandoff(body: string, items: DoneCheckItem[]): string | null {
  const needles = items.map((item) => item.command ?? item.text).filter((n) => n.length > 0)
  if (needles.length === 0) return null
  let inHandoff = false
  let changed = false
  const lines = body.split(/\r\n|\r|\n/).map((line) => {
    if (/^#{1,6}\s/.test(line)) inHandoff = /^#{1,6}\s*Handoff\s*:?\s*$/i.test(line.trim())
    if (!inHandoff || !/^\s*[-*]\s*\[ \]/.test(line)) return line
    if (!needles.some((needle) => line.includes(needle))) return line
    changed = true
    return line.replace(/^(\s*[-*]\s*)\[ \]/, '$1[x]')
  })
  return changed ? lines.join('\n') : null
}

/**
 * The environment a checkout's commands run in: the `.nvmrc` Node first on PATH, and a `pnpm` shim when that Node ships none (#1240).
 * `cleanup` removes the shim. `binDir` is null when the checkout names no Node or the machine lacks it; `nodeMissing` then explains why.
 */
export function checkoutEnv(dir: string, io: Pick<DoneCheckIo, 'nodeBinDir' | 'runningNodeBinDir' | 'pathExists'>): { env: NodeJS.ProcessEnv; binDir: string | null; nodeNote: string; nodeMissing: string | null; cleanup(): void } {
  const nvmrc = existsSync(path.join(dir, '.nvmrc')) ? readFileSync(path.join(dir, '.nvmrc'), 'utf8').trim() : ''
  const major = /^v?(\d+)/.exec(nvmrc)?.[1] ?? null
  const binDir = major === null ? null : (io.nodeBinDir(major) ?? io.runningNodeBinDir?.(major) ?? null)
  const nodeNote = major === null ? 'no .nvmrc, machine Node' : binDir === null ? `Node ${major} not installed` : `Node ${major}`
  const nodeMissing = major !== null && binDir === null ? `Node ${major} (the repo's .nvmrc) is not installed on this machine` : null
  const shim = pnpmShim({ binDir, packageManager: packageManagerField(dir), pathExists: io.pathExists })
  const pathPrefix = [shim?.dir, binDir].filter((entry): entry is string => entry != null)
  const docketship = docketshipShim(dir)
  const env: NodeJS.ProcessEnv = {
    ...ports().env.all(),
    DOCKETSHIP_DONE_CHECK: '1',
    CI: '1',
    NO_COLOR: '1',
    ...(shim === null ? {} : { COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' }),
    // The docketship shim goes last, so a `docketship` already on the machine's PATH still wins (#4175).
    PATH: [...pathPrefix, ports().env.get('PATH') ?? '', docketship.dir].join(path.delimiter),
  }
  return {
    env,
    binDir,
    nodeNote,
    nodeMissing,
    cleanup: () => {
      shim?.cleanup()
      docketship.cleanup()
    },
  }
}

const UNBUILT_DOCKETSHIP_REASON = 'the command runs `docketship` with no build before it, and this repo builds `docketship` into dist/cli.js, so on a machine with no installed copy it would fail at the merge commit; put `pnpm install --frozen-lockfile --ignore-scripts && pnpm build &&` before it in the same command'

const PackageBinSchema = z.object({ name: z.string().optional(), bin: z.union([z.string(), z.record(z.string(), z.string())]).optional() })

/** docketship#4786: whether the checkout's own `docketship` is the `dist/cli.js` its build writes, as its `package.json` declares it. */
function buildsDocketship(dir: string): boolean {
  try {
    const { name, bin } = PackageBinSchema.parse(JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')))
    const target = typeof bin === 'string' ? (name === 'docketship' ? bin : undefined) : bin?.docketship
    return target?.replace(/^\.\//, '') === 'dist/cli.js'
  } catch {
    return false
  }
}

/** The command marked unrunnable when it makes a change no unattended run may make (`findRefusedChanges`); null when it makes none. */
function refuseChanges<T extends PreparedCommand>(prepared: T, which: '' | 'joined '): T | null {
  const refused = findRefusedChanges(prepared.command)[0]
  return refused === undefined ? null : { ...prepared, unrunnable: `the ${which}command ${refused.does}; done-check does not start it` }
}

/**
 * docketship#4158: `holdsStatus` is asked only when the machine lacks the `.nvmrc` Node; true stops the run before any item starts, with `nodeMissing` set, so a machine that cannot run the items never posts over a result already on the commit.
 */
/** docketship#167: the looks-done dry run runs its items in a scratch checkout the way a post-merge run does. */
export async function runItemsInCheckout(items: DoneCheckItem[], subject: { repo: string; pr: number; sha: string; isFlux: () => Promise<boolean> }, checkout: Checkout, io: DoneCheckIo, mergeSha: string | null, holdsStatus: () => Promise<boolean>, itemTimeoutMs: number, signal?: AbortSignal): Promise<{ results: ItemResult[]; nodeNote: string } | { nodeMissing: string }> {
  const { pr, sha } = subject
  const { env, binDir, nodeNote, nodeMissing, cleanup } = checkoutEnv(checkout.dir, io)
  if (nodeMissing !== null) {
    let held: boolean
    try {
      held = await holdsStatus()
    } catch (error) {
      cleanup()
      throw error
    }
    if (held) {
      cleanup()
      return { nodeMissing }
    }
  }
  const flux = (await subject.isFlux()) ? createFluxStack(checkout.dir, env, sha, io, itemTimeoutMs, signal) : null
  try {
    const ciNode = binDir === null ? null : path.join(binDir, 'node')
    const results: ItemResult[] = []
    let journeys: Map<string, JourneyResult> | null = null
    const ownDocketship = buildsDocketship(checkout.dir)
    // docketship#4786: the items share one checkout and run in order, so what an earlier one builds is there for a later one.
    let built = false
    for (const item of items) {
      if (item.tag === 'journey' && flux !== null) {
        results.push(await flux.run(item))
        signal?.throwIfAborted()
        continue
      }
      if (item.tag === 'journey') {
        const unrunnable = journeyUnrunnable(item, io, nodeMissing)
        if (unrunnable !== null) {
          results.push({ item, status: 'unrunnable', reason: unrunnable, lines: [] })
          continue
        }
        journeys ??= await runJourneys(items, checkout.dir, env, io, signal)
        built = true
        signal?.throwIfAborted()
        const found = journeys.get(item.journeyRef ?? '')
        const status = found?.ok === true ? 'pass' : 'fail'
        results.push({ item, status, reason: status === 'pass' ? null : (found?.detail ?? ''), lines: stampLines(sha, `journey ${item.journeyRef}: ${status} (${found?.detail ?? ''})`) })
        continue
      }
      const ctx = { pr, sha, mergeSha, ciNode, pathExists: io.pathExists }
      const steps = [item, ...item.joined].map(({ command, expectExit, expectPrints }): PreparedStep => {
        const prepared = prepareCommand({ ...item, command }, ctx)
        return { ...prepared, unrunnable: prepared.unrunnable ?? nodeMissing, expectExit, ...(expectPrints === undefined ? {} : { expectPrints }) }
      }).map((step, index): PreparedStep => refuseChanges(step, index === 0 ? '' : 'joined ') ?? requireVariables(item, step, env, index === 0 ? '' : 'joined '))
      // docketship#4786: an item left for the merge commit runs nothing now, so a build it will lack is read from its text. At the merge commit no step waits.
      const waits = steps.some((step) => step.afterMerge === true)
      const checked = steps.map((step): PreparedStep => {
        const unbuilt = waits && ownDocketship && !built && runsUnbuiltDocketship(step.command)
        built ||= BUILD_STEP_RE.test(step.command)
        return unbuilt ? { ...step, unrunnable: step.unrunnable ?? UNBUILT_DOCKETSHIP_REASON } : step
      })
      const preparedBad = item.knownBad === null ? null : prepareCommand({ ...item, command: item.knownBad }, ctx)
      // docketship#4814: the known-bad command is started too, so it takes the same refusals; `runItem` names it as the known-bad one.
      const bad = preparedBad === null ? null : (refuseChanges(preparedBad, '') ?? requireVariables(item, preparedBad, env, ''))
      results.push(await runItem(item, sha, checked, bad, io, { cwd: checkout.dir, env, timeoutMs: itemTimeoutMs, ...(signal === undefined ? {} : { signal }) }))
      // An abort kills the command, which reads as a failed item; the run stops here instead of posting that as a result.
      signal?.throwIfAborted()
    }
    return { results, nodeNote }
  } finally {
    // The stack stops without the abort signal: an aborted run must still stop the stack it started.
    await flux?.stop()
    cleanup()
  }
}

/** docketship#4144, #4154: what `scripts/flux-ctl journey <ref>` printed: the `result` of its JSON, `failedStep` when the journey failed and `reason` when it did not run (`error`). Null when no JSON result is in the output. */
function parseFluxResult(output: string): { result: 'pass' | 'fail' | 'error'; failedStep: string | null; reason: string | null } | null {
  const asText = (value: unknown): string | null => (value == null ? null : typeof value === 'string' ? value : JSON.stringify(value))
  const candidates = [output.trim(), ...output.split('\n').map((line) => line.trim()).filter((line) => line.startsWith('{')).reverse()]
  for (const text of candidates) {
    try {
      const parsed: unknown = JSON.parse(text)
      const found = z.object({ result: z.enum(['pass', 'fail', 'error']), failedStep: z.unknown().optional(), reason: z.unknown().optional() }).safeParse(parsed)
      if (!found.success) continue
      return { result: found.data.result, failedStep: asText(found.data.failedStep), reason: asText(found.data.reason) }
    } catch {
      continue
    }
  }
  const loose = /"result"\s*:\s*"(pass|fail|error)"/.exec(output)?.[1]
  if (loose !== 'pass' && loose !== 'fail' && loose !== 'error') return null
  return { result: loose, failedStep: /"failedStep"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(output)?.[1] ?? null, reason: /"reason"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(output)?.[1] ?? null }
}

/**
 * docketship#4144: one `scripts/flux-ctl` stack for every `journey:` item of a run. `up` runs before the first item that can run, each item calls
 * `journey <ref>`, and `stop` runs `down` once when `up` was attempted, whatever the items did.
 */
function createFluxStack(dir: string, env: NodeJS.ProcessEnv, sha: string, io: DoneCheckIo, itemTimeoutMs: number, signal?: AbortSignal) {
  let up: Promise<string | null> | null = null
  const exec = (command: string, withSignal: boolean) => io.exec(command, { cwd: dir, env, input: '', timeoutMs: itemTimeoutMs, ...(withSignal && signal !== undefined ? { signal } : {}) })
  const unrunnable = (item: DoneCheckItem, reason: string, lines: string[] = []): ItemResult => ({ item, status: 'unrunnable', reason, lines })
  return {
    async run(item: DoneCheckItem): Promise<ItemResult> {
      if (item.journeyRef === null) return unrunnable(item, 'the item names no <feature>/<name> journey')
      if (!io.pathExists(path.join(dir, FLUX_CTL))) return unrunnable(item, `${FLUX_CTL.replace(path.sep, '/')} is not in the checkout`)
      up ??= exec(`${FLUX_CTL} up`, true).then((done) => (done.code === 0 ? null : done.timedOut === true ? `${FLUX_CTL} up ${timedOutReason(itemTimeoutMs)}` : `${FLUX_CTL} up exited ${done.code ?? 'by signal or timeout'}`))
      const upFailure = await up
      if (upFailure !== null) return unrunnable(item, upFailure)
      const command = `${FLUX_CTL} journey ${shellArg(item.journeyRef)}`
      const done = await exec(command, true)
      const lines = stampLines(sha, done.output)
      // docketship#4327: a journey the runner stopped at its time limit did not run to a result, as a `cmd:` item that timed out.
      if (done.timedOut === true) return { item, status: 'unrunnable', reason: timedOutReason(itemTimeoutMs), lines, cutLines: done.cutLines ?? 0 }
      const printed = parseFluxResult(done.output)
      const exited = done.code === null ? 'by signal or timeout' : String(done.code)
      if (printed === null) return { item, status: 'fail', reason: `${FLUX_CTL} journey ${item.journeyRef} printed no result (exit ${exited})`, lines, cutLines: done.cutLines ?? 0 }
      if (printed.result === 'error') return { item, status: 'unrunnable', reason: `journey ${item.journeyRef} did not run: ${printed.reason ?? 'no reason given'}`, lines, cutLines: done.cutLines ?? 0 }
      if (printed.result === 'fail') return { item, status: 'fail', reason: `journey ${item.journeyRef} failed at step: ${printed.failedStep ?? 'not named'}`, lines, cutLines: done.cutLines ?? 0 }
      if (done.code !== 0) return { item, status: 'fail', reason: `journey ${item.journeyRef} printed pass but exited ${exited}`, lines, cutLines: done.cutLines ?? 0 }
      return { item, status: 'pass', reason: null, lines, cutLines: done.cutLines ?? 0 }
    },
    async stop(): Promise<void> {
      if (up !== null) await exec(`${FLUX_CTL} down`, false)
    },
  }
}

/** docketship#4144, #4154: posts `docketship/journeys` for the `journey:` items of a flux PR. `failure` when a journey failed, `error` when none failed and one did not run, `success` otherwise. A run with no `journey:` item only clears an earlier red one (#4815). */
async function postJourneysStatus(io: DoneCheckIo, repo: string, sha: string, results: ItemResult[], isFlux: () => Promise<boolean>, signal?: AbortSignal): Promise<void> {
  if (!(await isFlux())) return
  const journeys = results.filter((r) => r.item.tag === 'journey')
  if (journeys.length === 0) {
    await clearStaleJourneys(io, repo, sha, isFlux, signal)
    return
  }
  const count = (s: ItemStatus): number => journeys.filter((r) => r.status === s).length
  const failed = journeys.filter((r) => r.status !== 'pass').map((r) => r.item.journeyRef ?? r.item.text)
  const text = `${count('pass')} passed, ${count('fail')} failed, ${count('unrunnable')} unrunnable of ${journeys.length}${failed.length > 0 ? `; not passing: ${failed.join(', ')}` : ''}`
  await ghRead(io, ['api', `repos/${repo}/statuses/${sha}`, '-f', `state=${count('fail') > 0 ? 'failure' : failed.length > 0 ? 'error' : 'success'}`, '-f', `context=${JOURNEYS_CONTEXT}`, '-f', `description=${text.slice(0, 140)}`], signal)
}

function journeyUnrunnable(item: DoneCheckItem, io: DoneCheckIo, nodeMissing: string | null): string | null {
  if (item.journeyRef === null) return 'the item names no <feature>/<name> journey'
  if (io.sandboxSnapshot === undefined) return 'this machine has no sandbox runner for journey: items'
  return nodeMissing
}

/** Every journey ref of the run, evaluated on one sandbox page read from the checkout, against the checkout's own feature map. */
async function runJourneys(items: DoneCheckItem[], dir: string, env: NodeJS.ProcessEnv, io: DoneCheckIo, signal?: AbortSignal): Promise<Map<string, JourneyResult>> {
  const refs = [...new Set(items.flatMap((item) => (item.journeyRef === null ? [] : [item.journeyRef])))]
  let map: ReturnType<typeof readJourneyMap>
  try {
    map = readJourneyMap(path.join(dir, 'verify', 'features'))
  } catch (error) {
    const detail = `the feature map does not parse: ${error instanceof Error ? error.message : String(error)}`
    return new Map(refs.map((ref) => [ref, { ref, ok: false, detail }]))
  }
  const results = await runLiveJourneys({ map, refs: async () => refs, snapshot: () => (io.sandboxSnapshot as NonNullable<DoneCheckIo['sandboxSnapshot']>)(dir, env, signal) })
  return new Map(results.map((result) => [result.ref, result]))
}

/** The repo's `packageManager` field (`pnpm@12.10.1`), or null when package.json names none or does not parse. */
function packageManagerField(dir: string): string | null {
  try {
    const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as { packageManager?: unknown }
    return typeof pkg.packageManager === 'string' ? pkg.packageManager : null
  } catch {
    return null
  }
}

const PNPM_PACKAGE_MANAGER_RE = /^pnpm@/

const shellArg = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`

/**
 * #1240: the `.nvmrc` Node's bin dir holds `corepack` but no `pnpm`, so a `pnpm` cmd: item exited 127. When the repo's
 * `package.json` names `packageManager: pnpm@<v>` and that bin dir has no `pnpm`, this writes a `pnpm` shim that forwards to
 * the Node's `corepack pnpm` (the machine's own pnpm, at `~/.local/bin` or vite-plus's dir, when the Node ships no corepack).
 * Returns null when nothing needs or provides a shim.
 */
export function pnpmShim(opts: { binDir: string | null; packageManager: string | null; pathExists(p: string): boolean; home?: string }): { /** A temp dir to prepend to PATH; it holds a `pnpm` script. */ dir: string; cleanup(): void } | null {
  if (opts.binDir === null || !PNPM_PACKAGE_MANAGER_RE.test(opts.packageManager ?? '')) return null
  if (opts.pathExists(path.join(opts.binDir, 'pnpm'))) return null
  const home = opts.home ?? homedir()
  const corepack = path.join(opts.binDir, 'corepack')
  const machine = [path.join(home, '.local', 'bin', 'pnpm'), path.join(home, '.local', 'share', 'vite-plus', 'bin', 'pnpm')].find((p) => opts.pathExists(p))
  const target = opts.pathExists(corepack) ? [corepack, 'pnpm'] : machine === undefined ? null : [machine]
  if (target === null) return null
  const dir = mkdtempSync(path.join(tmpdir(), 'done-check-pnpm-'))
  writeFileSync(path.join(dir, 'pnpm'), `#!/bin/sh\nexec ${target.map(shellArg).join(' ')} "$@"\n`, { mode: 0o755 })
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/**
 * docketship#4175: a `cmd:` item that starts with `docketship` ran on a machine whose PATH lacks the installed binary and posted
 * `command not found: docketship`. The shim goes at the end of PATH. It runs the checkout's `dist/cli.js` (tested when the item runs,
 * so an earlier item can build it), then `~/.local/bin/docketship`, and otherwise exits 1 with a message that names the missing build.
 */
function docketshipShim(checkoutDir: string, home: string = homedir()): { /** A temp dir to append to PATH; it holds a `docketship` script. */ dir: string; cleanup(): void } {
  const dir = mkdtempSync(path.join(tmpdir(), 'done-check-docketship-'))
  const cli = path.join(checkoutDir, 'dist', 'cli.js')
  const installed = path.join(home, '.local', 'bin', 'docketship')
  const lines = [
    '#!/bin/sh',
    `if [ -f ${shellArg(cli)} ]; then exec node ${shellArg(cli)} "$@"; fi`,
    `if [ -x ${shellArg(installed)} ]; then exec ${shellArg(installed)} "$@"; fi`,
    `echo 'docketship is not installed on this machine and the checkout has no dist/cli.js (run pnpm build first)' >&2`,
    'exit 1',
    '',
  ]
  writeFileSync(path.join(dir, 'docketship'), lines.join('\n'), { mode: 0o755 })
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

export async function execShell(command: string, opts: ExecOptions): Promise<ExecResult> {
  try {
    const done = await ports().env.run('/bin/sh', ['-c', command], { cwd: opts.cwd, env: opts.env, input: opts.input, timeoutMs: opts.timeoutMs, maxBuffer: ITEM_MAX_BUFFER, tailLines: COMMENT_TAIL_LINES, ...(opts.onLine === undefined ? {} : { onLine: opts.onLine }), ...(opts.signal === undefined ? {} : { signal: opts.signal }) })
    const merged = mergeStreamTails(done.stdout, done.stderr, COMMENT_TAIL_LINES)
    return { code: 0, output: merged.text, stdout: done.stdout, cutLines: (done.cutLines ?? 0) + merged.droppedLines }
  } catch (error: unknown) {
    if (!(error instanceof RunError)) throw error
    const merged = mergeStreamTails(error.stdout, error.stderr, COMMENT_TAIL_LINES)
    // docketship#4327: `killed` also holds for an abort and for a full output buffer. An abort is the caller's own stop and is not a timeout.
    const timedOut = error.killed && opts.signal?.aborted !== true
    return { code: error.killed || typeof error.code !== 'number' ? null : error.code, output: merged.text, stdout: error.stdout, cutLines: error.cutLines + merged.droppedLines, ...(timedOut ? { timedOut } : {}) }
  }
}

const SANDBOX_UP_RE = /^\{.*\}$/m
const outputTail = (output: string): string => output.trim().split('\n').slice(-5).join('\n')

/**
 * #1084: the real sandbox runner. It installs and builds the checkout (`--ignore-scripts` keeps the install from rewriting the
 * repo's git hooks path), starts the checkout's own sandbox, reads its page with Playwright from this process, and stops the
 * sandbox by the state directory `sandbox up` printed.
 */
async function snapshotCheckout(dir: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<DriveSnapshot> {
  await buildCheckout(dir, env, signal)
  return readCheckoutPage(dir, env, signal)
}

const checkoutRunner = (dir: string, env: NodeJS.ProcessEnv, signal?: AbortSignal) => {
  const run = (command: string) => execShell(command, { cwd: dir, env, input: '', timeoutMs: ITEM_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) })
  const must = async (command: string): Promise<string> => {
    const done = await run(command)
    if (done.code !== 0) throw new Error(`${command} exited ${done.code ?? 'by signal or timeout'}: ${outputTail(done.output)}`)
    return done.output
  }
  return { run, must }
}

/** docketship#953: installs and builds the checkout; rejects with the failing step. */
export async function buildCheckout(dir: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<void> {
  const { must } = checkoutRunner(dir, env, signal)
  await must('pnpm install --frozen-lockfile --ignore-scripts')
  await must('pnpm build')
}

/** docketship#953: starts the built checkout's sandbox, reads its page once and stops the sandbox. */
export async function readCheckoutPage(dir: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<DriveSnapshot> {
  const { must } = checkoutRunner(dir, env, signal)
  const upLine = SANDBOX_UP_RE.exec(await must('node dist/cli.js sandbox up --json'))?.[0]
  if (upLine === undefined) throw new Error('sandbox up printed no JSON line')
  const started = z.object({ url: z.string(), stateDir: z.string(), token: z.string(), password: z.string().optional() }).parse(JSON.parse(upLine))
  try {
    const session = await openPicker(started.url, started.token, started.password)
    try {
      return await session.page.evaluate(readPage)
    } finally {
      await session.close()
    }
  } finally {
    // The stop runs without the abort signal: an aborted run must still stop the sandbox it started.
    await checkoutRunner(dir, env).run(`node dist/cli.js sandbox down --dir ${shellArg(started.stateDir)}`)
  }
}

/** The newest installed nvm Node whose version starts with `major`. */
export function nvmNodeBinDir(major: string, nvmRoot = path.join(homedir(), '.nvm', 'versions', 'node')): string | null {
  if (!existsSync(nvmRoot)) return null
  const versions = readdirSync(nvmRoot)
    .filter((name) => name === `v${major}` || name.startsWith(`v${major}.`))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  const newest = versions[versions.length - 1]
  const bin = newest === undefined ? null : path.join(nvmRoot, newest, 'bin')
  return bin !== null && existsSync(path.join(bin, 'node')) ? bin : null
}

/**
 * docketship#4158: the bin dir of the Node running this process when its major equals `major` (a machine whose Node comes from vite-plus has no `~/.nvm`).
 * #1065: only an equal major counts; `pnpm exec` on Macbook once ran Node 26 for a repo that pins 24.
 */
export function runningNodeBinDir(major: string, running: { version?: string; execPath?: string } = { version: process.version, execPath: process.execPath }): string | null {
  const runningMajor = /^v?(\d+)\./.exec(running.version ?? '')?.[1]
  return runningMajor === major && running.execPath !== undefined ? path.dirname(running.execPath) : null
}

/** A scratch dir holding a detached worktree of `sha`; a `worktree add` that fails removes the dir it just made. */
async function addScratchWorktree(git: GitRunner, repoDir: string, prefix: string, sha: string, signal?: AbortSignal): Promise<Checkout> {
  const scratch = mkdtempSync(path.join(tmpdir(), prefix))
  const dir = path.join(scratch, 'wt')
  const cleanup = async (): Promise<void> => {
    await git.run(['worktree', 'remove', '--force', dir], repoDir, { timeoutMs: SLOW_GIT_TIMEOUT_MS }).catch(() => undefined)
    rmSync(scratch, { recursive: true, force: true })
  }
  try {
    await retryHalfWrittenWorktree(`the scratch worktree of ${sha.slice(0, 7)}`, () => git.run(['worktree', 'add', '--detach', '--quiet', dir, sha], repoDir, { timeoutMs: SLOW_GIT_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) }))
  } catch (error) {
    // docketship#1687: no caller holds a Checkout yet, so the half-built scratch dir is removed here.
    await cleanup()
    throw error
  }
  // docketship#103: a bare worktree has no `.venv`, so an item that calls `.venv/bin/python` links the one the repo checkout holds. Cleanup removes only the link.
  const venv = path.join(repoDir, '.venv')
  if (existsSync(venv) && !existsSync(path.join(dir, '.venv'))) symlinkSync(venv, path.join(dir, '.venv'), 'dir')
  return { dir, cleanup }
}

/**
 * A detached worktree of the PR head, added to the git checkout in `repoDir`.
 * docketship#1701: the head is fetched into a ref of this run's own, because `FETCH_HEAD` is shared by every fetch in the checkout.
 * docketship#1734: the ref name ends in a per-call id, so two runs on the same PR and sha neither overwrite nor delete each other's ref.
 */
export function worktreeCheckout(repoDir: string, git: GitRunner = nodeGitRunner()): DoneCheckIo['checkout'] {
  return async (pr, sha, signal) => {
    const ref = `refs/docketship/done-check/${pr}-${sha}-${randomUUID()}`
    try {
      await retryLostRefLock(`the fetch of PR #${pr}'s head`, () => git.run(['fetch', '--quiet', 'origin', `+pull/${pr}/head:${ref}`], repoDir, { timeoutMs: SLOW_GIT_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) }))
      const fetched = (await git.run(['rev-parse', '--verify', `${ref}^{commit}`], repoDir)).stdout.trim()
      if (fetched !== sha) throw new Error(`PR #${pr} head moved from ${sha.slice(0, 7)} to ${fetched.slice(0, 7)} while done-check started`)
      return await addScratchWorktree(git, repoDir, 'done-check-', sha, signal)
    } finally {
      // The worktree is detached at `sha`, so the ref is no longer needed.
      await git.run(['update-ref', '-d', ref], repoDir).catch(() => undefined)
    }
  }
}

/** A detached worktree of a commit the remote already holds (a merge commit), added to the git checkout in `repoDir`. */
export function worktreeCheckoutAt(repoDir: string, git: GitRunner = nodeGitRunner()): NonNullable<DoneCheckIo['checkoutAt']> {
  return async (sha, signal) => {
    await retryLostRefLock(`the fetch before the checkout of ${sha.slice(0, 7)}`, () => git.run(['fetch', '--quiet', 'origin'], repoDir, { timeoutMs: SLOW_GIT_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) }))
    let have = ''
    try {
      have = (await git.run(['rev-parse', '--verify', '--quiet', `${sha}^{commit}`], repoDir)).stdout.trim()
    } catch {
      have = ''
    }
    if (have !== sha) throw new Error(`merge commit ${sha.slice(0, 7)} is not on the remote yet`)
    return addScratchWorktree(git, repoDir, 'done-check-at-', sha, signal)
  }
}

/** The `done-check` subcommand, against the real `gh`, `git` and shell. */
export async function doneCheckMain(argv: string[], signal?: AbortSignal): Promise<number> {
  if (argv[0] === '--lint') return (await import('./done-check-lint.js')).lintMain(argv.slice(1), (file) => readFileSync(file, 'utf8'))
  const dirAt = argv.indexOf('--repo-dir')
  const repoDir = (dirAt === -1 ? undefined : argv[dirAt + 1]) ?? process.cwd()
  const rest = dirAt === -1 ? argv : argv.filter((_, i) => i !== dirAt && i !== dirAt + 1)
  return runDoneCheck(rest, realDoneCheckIo(repoDir), signal === undefined ? {} : { signal })
}

/** docketship#5370: each repo's App writer once per run (`appWriteGhAsync`), so a run with many comments looks the token up once. */
function appCommentGh(): NonNullable<DoneCheckIo['commentGh']> {
  const held = new Map<string, Promise<Pick<GitHubPort, 'run'> | null>>()
  return (repo) => {
    const writer = held.get(repo) ?? appWriteGhAsync(repo, ghPort, (text) => void process.stderr.write(text))
    held.set(repo, writer)
    return writer
  }
}

/** The real `gh`, `git` and shell, with both scratch-worktree checkouts rooted at `repoDir`. Comments are written as the App (`commentGh`). */
export function realDoneCheckIo(repoDir: string): DoneCheckIo {
  return {
    gh: ghPort,
    commentGh: appCommentGh(),
    checkout: worktreeCheckout(repoDir),
    checkoutAt: worktreeCheckoutAt(repoDir),
    exec: execShell,
    sandboxSnapshot: snapshotCheckout,
    nodeBinDir: (major) => nvmNodeBinDir(major),
    runningNodeBinDir: (major) => runningNodeBinDir(major),
    pathExists: existsSync,
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  }
}
