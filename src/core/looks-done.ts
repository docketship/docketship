// docketship#167 (epic #165): a merge can meet an open story that no thread has started. On 2026-12-13 three moved stories (#79, #81, #85) had every machine-checkable Done-when item
// met on `develop` and stayed open. After a PR merges, the hub dry-runs the Done-when of each open story whose items cite a path the PR changed, or that shares the PR's epic, once for
// that merge, and parks a "looks done" question on a story whose run items all pass. The dry run writes nothing to GitHub and closes nothing (a story with an unmet `owner:` item gets the
// card with that item named). Pure: no I/O. The run is `src/done-check/looks-done-run.ts`; the pass that sends it is the hub's `looksDones` (`packages/hub/src/automation-launch-rules.ts`).
import { doneWhenLines, scanDoneWhenItems } from './done-when-items.js'
import { DONE_WHEN_TAG_WORDS } from './done-when-tag.js'
import type { AutomationRecord, IssueFacts, SubjectKey } from './model.js'
import type { ParkQuestion } from './park-question.js'

/** Open stories one merge dry-runs at most: each run checks out the merge commit and may install and test, so a merge into a large epic does not start them all. */
const LOOKS_DONE_LIMIT = 5

/** The record key of one story's dry run for one merge: the PR and its merge commit. */
export const looksDoneKey = (pr: number, mergeSha: string): string => `${pr}@${mergeSha}`

/** The record key of one story's backfill dry run: the default branch commit it ran at. `looksDoneKey`'s `<pr>@<sha>` carries a PR; the backfill has none. */
export const looksDoneBackfillKey = (sha: string): string => `backfill@${sha}`

const BACKTICK_SPAN_RE = /`([^`\n]+)`/g
const ITEM_TAG_RE = new RegExp(`^\\s*[-*]\\s*(?:\\[[ xX]\\]\\s*)?(?:\`(${DONE_WHEN_TAG_WORDS}):\`|(${DONE_WHEN_TAG_WORDS}):)\\s*(.*)$`)
/** A repo path: two or more segments, no URL, placeholder, variable or glob, written plain or with a `:line` suffix. */
const PATH_RE = /^(?:\.\/)?[A-Za-z0-9_@.][A-Za-z0-9_@.-]*(?:\/[A-Za-z0-9_@.[\]-]+)+\/?$/
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/
const EVIDENCE_RE = /\bEvidence\b\s*:/i

/** True when `issue` was filed after `commitTime`: evidence at that commit predates the story and cannot show its work was done. */
const filedAfter = (issue: IssueFacts, commitTime: string): boolean => Date.parse(issue.createdAt) > Date.parse(commitTime)

/** True when an `Evidence:` line of the body names the test file; a bare test path in the item text is the claim, not the evidence. */
const evidenceNames = (body: string, testPath: string): boolean => body.split('\n').some((line) => EVIDENCE_RE.test(line) && line.includes(testPath))

/** The repo path a token names, without quotes, trailing punctuation or a `:line` suffix; null when the token is no path. */
function pathOf(token: string): string | null {
  const bare = token.replace(/^["'(]+|["'),;.]+$/g, '').replace(/:\d+(?::\d+)?$/, '')
  if (bare.includes('//') || bare.startsWith('.../')) return null
  const normal = bare.replace(/^\.\//, '')
  return PATH_RE.test(bare) && normal !== '' ? normal : null
}

/** One Done-when line's tag and the text after it; null for a line that is no tagged item. */
function itemOf(line: string): { tag: string; rest: string } | null {
  const m = ITEM_TAG_RE.exec(line)
  return m === null ? null : { tag: m[1] ?? m[2] ?? '', rest: m[3] ?? '' }
}

/** The repo paths the backticked spans of a story's `test:` and `cmd:` Done-when items name, in order, each once. `owner:` and `journey:` items, and anything outside `## Done when`, name none. */
export function doneWhenPaths(body: string): string[] {
  const out: string[] = []
  for (const line of doneWhenLines(body)) {
    const item = itemOf(line)
    if (item === null || (item.tag !== 'test' && item.tag !== 'cmd')) continue
    for (const span of item.rest.matchAll(BACKTICK_SPAN_RE)) {
      for (const token of (span[1] ?? '').split(/\s+/)) {
        const found = pathOf(token)
        if (found !== null && !out.includes(found)) out.push(found)
      }
    }
  }
  return out
}

/** True when a changed path is the cited path, or lies under the cited directory (`src/core/` covers `src/core/a.ts`). */
const covers = (cited: string, changed: string): boolean => changed === cited || (cited.endsWith('/') && changed.startsWith(cited))

interface LooksDonePick {
  story: SubjectKey
  number: number
  /** `path`: an item cites a path the merge changed. `epic`: the story shares the merged PR's epic. */
  why: 'path' | 'epic'
  /** The cited paths the merge changed; empty for `epic`. */
  paths: string[]
}

/**
 * The open stories one merge dry-runs, path matches first. A story the PR closes, a closed story, a story with an open PR (its row already reads in review), a story with no Done-when,
 * a story of another repo, and a story with a `looks-done` record for this PR and merge commit are left out. `issue.doneWhenPaths` is read from the body once, when the issue is read.
 */
export function pickLooksDone(input: {
  repo: string
  pr: number
  mergeSha: string
  changedPaths: readonly string[]
  /** The story numbers the merged PR closes. */
  closing: readonly number[]
  /** The epics of the stories the PR closes. */
  epicsOfPr: readonly SubjectKey[]
  issues: readonly IssueFacts[]
  automation: readonly AutomationRecord[]
  limit?: number
}): LooksDonePick[] {
  const key = looksDoneKey(input.pr, input.mergeSha)
  const done = new Set(input.automation.filter((r) => r.rule === 'looks-done' && r.key === key).map((r) => r.threadId))
  const picks: LooksDonePick[] = []
  for (const issue of input.issues) {
    if (issue.repo.toLowerCase() !== input.repo.toLowerCase() || issue.kind !== 'story' || issue.state !== 'open' || !issue.hasDoneWhen) continue
    if (input.closing.includes(issue.number) || issue.closingPrs.length > 0 || done.has(issue.key)) continue
    const paths = (issue.doneWhenPaths ?? []).filter((cited) => input.changedPaths.some((changed) => covers(cited, changed)))
    if (paths.length > 0) picks.push({ story: issue.key, number: issue.number, why: 'path', paths })
    else if (issue.epic !== null && input.epicsOfPr.includes(issue.epic)) picks.push({ story: issue.key, number: issue.number, why: 'epic', paths: [] })
  }
  const ordered = [...picks.filter((p) => p.why === 'path'), ...picks.filter((p) => p.why === 'epic')]
  return ordered.slice(0, input.limit ?? LOOKS_DONE_LIMIT)
}

/**
 * docketship#175: the open stories one hub pass dry-runs at the head of a repo's default branch, because a merge met them before the merge pass (#167) shipped and no later merge touches them. A story that
 * has any `looks-done` record (a merge's run or an earlier backfill run) is left out, so each story runs once. A story filed after the head commit (docketship#183: its evidence predates it), a closed story, a story with an open PR (its row already reads in review), a story with no
 * Done-when, an epic and a story of another repo are left out. At most `limit` (5) come back, in the order the issues are given.
 */
export function pickLooksDoneBackfill(input: { repo: string; /** The ISO commit time of the head the backfill dry-runs. */ headTime: string; issues: readonly IssueFacts[]; automation: readonly AutomationRecord[]; limit?: number }): Array<{ story: SubjectKey; number: number }> {
  const ran = new Set(input.automation.filter((r) => r.rule === 'looks-done').map((r) => r.threadId))
  const picks: Array<{ story: SubjectKey; number: number }> = []
  for (const issue of input.issues) {
    if (issue.repo.toLowerCase() !== input.repo.toLowerCase() || issue.kind !== 'story' || issue.state !== 'open' || !issue.hasDoneWhen) continue
    if (issue.closingPrs.length > 0 || ran.has(issue.key) || filedAfter(issue, input.headTime)) continue
    picks.push({ story: issue.key, number: issue.number })
  }
  return picks.slice(0, input.limit ?? LOOKS_DONE_LIMIT)
}

/** One Done-when item the dry run runs: a `cmd:` item as written, or a `test:` item that names a test file and has an `Evidence:` line naming that file (docketship#183: an existing test file alone does not show the behavior it describes exists). */
interface LooksDoneRunItem {
  tag: 'cmd' | 'test'
  /** `<tag>: <rest>`, as `parseDoneCheckItems` writes an item's text. */
  text: string
  /** The test file a `test:` item names. */
  testPath?: string
}

interface LooksDoneNotRun {
  text: string
  reason: 'post-deploy' | 'journey' | 'names no test file' | 'names no command' | 'no Evidence line names the test file'
}

/** What the dry run runs and what it leaves unrun, from a story body. `owner:` items are neither: the run reads whether the owner accepted each. */
export function looksDonePlan(body: string): { run: LooksDoneRunItem[]; notRun: LooksDoneNotRun[] } {
  const scanned = new Map(scanDoneWhenItems(body).map((item) => [item.line, item]))
  const run: LooksDoneRunItem[] = []
  const notRun: LooksDoneNotRun[] = []
  for (const line of doneWhenLines(body)) {
    const item = itemOf(line)
    if (item === null) continue
    const text = `${item.tag}: ${item.rest}`.trim()
    if (item.tag === 'test') {
      const testPath = [...item.rest.matchAll(BACKTICK_SPAN_RE)].flatMap((m) => (m[1] ?? '').split(/\s+/)).map(pathOf).find((p): p is string => p !== null && TEST_FILE_RE.test(p))
      if (testPath === undefined) notRun.push({ text, reason: 'names no test file' })
      else if (!evidenceNames(body, testPath)) notRun.push({ text, reason: 'no Evidence line names the test file' })
      else run.push({ tag: 'test', text, testPath })
      continue
    }
    const read = scanned.get(line)
    if (read === undefined) continue
    if (item.tag === 'journey') notRun.push({ text, reason: 'journey' })
    else if (read.postDeploy) notRun.push({ text, reason: 'post-deploy' })
    else if (read.command === null) notRun.push({ text, reason: 'names no command' })
    else run.push({ tag: 'cmd', text })
  }
  return { run, notRun }
}

/** What a dry run found, as item texts. `passing` and `failing` are the run items by result; `notRun` the items it left unrun; `ownerOpen` the `owner:` items no one accepted. */
export interface LooksDoneReport {
  passing: string[]
  failing: string[]
  notRun: string[]
  ownerOpen: string[]
}

/** `close` only when every Done-when item ran and passed with no unrun items and no open `owner:` items; any failing, unrun or open owner item returns `none` so nothing closes prematurely and no "Leave the story open" card is parked. */
export const looksDoneVerdict = (report: LooksDoneReport): 'close' | 'none' =>
  report.failing.length === 0 && report.passing.length > 0 && report.notRun.length === 0 && report.ownerOpen.length === 0 ? 'close' : 'none'

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()
const listed = (items: readonly string[]): string => items.map(oneLine).join('; ')

/** The audit comment posted before auto-closing a story whose Done-when items all ran and passed on the default branch. */
export function looksDoneCloseComment({ pr, sha, report }: { pr: number | null; sha: string; report: LooksDoneReport }): string {
  const met = pr === null ? `at commit \`${sha}\` on the default branch` : `at merge commit \`${sha}\` (PR #${pr})`
  return [
    `Closed automatically: every Done-when item ran and passed ${met}.`,
    '',
    ...report.passing.map((item) => `- Passed: ${oneLine(item)}`),
    '',
    'Reopen this story if work remains.',
  ].join('\n')
}

/** The park question a story that looks done gets. With an `owner:` item still open the default is to leave the story open: nothing closes it automatically. */
export function looksDoneQuestion({ repo, story, pr, sha, report }: { repo: string; story: number; pr: number | null; sha: string; report: LooksDoneReport }): ParkQuestion {
  const owner = report.ownerOpen.length > 0
  const met = pr === null ? 'at the head of the default branch' : `after PR #${pr}`
  const lead = `Story #${story} looks done ${met}: close it? A dry run of its Done-when at ${pr === null ? 'commit' : 'merge commit'} \`${sha}\` passed ${report.passing.length === 1 ? 'this item' : 'these items'}: ${listed(report.passing)}.`
  const unrun = report.notRun.length === 0 ? '' : ` Not run: ${listed(report.notRun)}.`
  const open = owner ? ` Still open for the owner: ${listed(report.ownerOpen)}.` : ''
  const options = " Options: (a) Close the story as done by the merged PR; (b) Leave the story open"
  const base = owner ? "Claude's default: (b), because an `owner:` item is still open and docketship closes nothing automatically." : "Claude's default: (a), because every item the dry run could run passed at that commit."
  return { id: `looks-done ${repo}#${story} ${pr === null ? looksDoneBackfillKey(sha) : looksDoneKey(pr, sha)}`, text: `${lead}${unrun}${open}${options}. ${base}` }
}

/** A merge the pass has not read yet: the PR's subject key, its repo and number, and its merge commit. */
interface LooksDoneIntent {
  subject: SubjectKey
  repo: string
  pr: number
  mergeSha: string
}

/** How old a merge may be and still be dry-run for: the pass runs on a hub that was up, so an older `post-merge-intent` is history, not a merge this change should answer for. */
const LOOKS_DONE_WINDOW_MS = 24 * 60 * 60_000

/** The merges to read now: a `post-merge-intent` record within `LOOKS_DONE_WINDOW_MS` with no `looks-done-pass` record for its PR subject and merge commit. */
export function pickLooksDoneIntents(input: { automation: readonly AutomationRecord[]; now: Date }): LooksDoneIntent[] {
  const read = new Set(input.automation.filter((r) => r.rule === 'looks-done-pass' && r.key !== null).map((r) => `${r.threadId}\0${r.key}`))
  return input.automation.flatMap((record) => {
    if (record.rule !== 'post-merge-intent' || record.key === null || read.has(`${record.threadId}\0${record.key}`)) return []
    if (input.now.getTime() - Date.parse(record.at) > LOOKS_DONE_WINDOW_MS) return []
    let value: { repo?: unknown; pr?: unknown }
    try {
      value = JSON.parse(record.value ?? '') as { repo?: unknown; pr?: unknown }
    } catch {
      return []
    }
    return typeof value.repo === 'string' && typeof value.pr === 'number' ? [{ subject: record.threadId, repo: value.repo, pr: value.pr, mergeSha: record.key }] : []
  })
}

/** The bullet of a looks-done park question, as `looksDoneQuestion` writes it. */
export const LOOKS_DONE_BULLET_RE = /^Story #\d+ looks done (?:after PR #\d+|at the head of the default branch): close it\?/
const ASKED_SHA_RE = /commit `([0-9a-f]{7,40})`/

/** docketship#183: each open story's unanswered looks-done question with the commit its dry run ran at. */
export function looksDoneAsks(issues: readonly IssueFacts[]): Array<{ story: SubjectKey; repo: string; sha: string }> {
  return issues.flatMap((issue) => {
    if (issue.kind !== 'story' || issue.state !== 'open') return []
    const sha = issue.parked.filter((bullet) => LOOKS_DONE_BULLET_RE.test(bullet)).flatMap((bullet) => ASKED_SHA_RE.exec(bullet)?.[1] ?? [])[0]
    return sha === undefined ? [] : [{ story: issue.key, repo: issue.repo, sha }]
  })
}

/** docketship#183: the stories whose unanswered looks-done question ran at a commit older than the story. `commitTimes` maps `<repo>@<sha>` (lower case) to the commit's ISO time; a commit with no time keeps its question. */
export function pickLooksDoneRetractions(issues: readonly IssueFacts[], commitTimes: ReadonlyMap<string, string>): SubjectKey[] {
  const byKey = new Map(issues.map((issue) => [issue.key, issue]))
  return looksDoneAsks(issues).flatMap(({ story, repo, sha }) => {
    const time = commitTimes.get(`${repo}@${sha}`.toLowerCase())
    const issue = byKey.get(story)
    return time !== undefined && issue !== undefined && filedAfter(issue, time) ? [story] : []
  })
}
