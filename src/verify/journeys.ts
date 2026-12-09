// docketship#949: a story's `journey: <feature>/<name>` Done-when item names a journey in the feature map (verify/features/<feature>.md).
// A journey is a list of read-only checks on a snapshot of the picker page. The grammar has no click step, so a journey cannot write
// to the live picker (the story's Won't line); `docketship drive click` stays sandbox-only. `verify-live` runs the journeys of the
// story its merge sha closes against the live page, after its build check passes.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { DriveSnapshot } from '../sandbox/drive-snapshot.js'
import type { GitHubPort } from '../ports/index.js'

import { errorMessage } from '../util/errors.js'
import { doneWhenLines } from '../core/done-when-items.js'
import { ClosingRefSchema, sameRepoNumbers } from '../core/closing-refs.js'
type JourneyCheck =
  | { kind: 'rows'; min: number }
  | { kind: 'banner-none' }
  | { kind: 'section'; name: string }
  | { kind: 'action'; op: string }

export interface Journey {
  feature: string
  name: string
  checks: JourneyCheck[]
}

export interface JourneyResult {
  /** `<feature>/<name>`. */
  ref: string
  ok: boolean
  detail: string
}

const ROWS_CHECK_RE = /^rows >= (\d+)$/
const SECTION_CHECK_RE = /^section ([a-z][a-z0-9:-]*)$/
const ACTION_CHECK_RE = /^action ([a-z][a-z0-9-]*)$/
const JOURNEY_BULLET_RE = /^-\s+([a-z0-9][a-z0-9-]*):\s*(.+?)\s*$/
const JOURNEY_ITEM_RE = /^\s*[-*]\s*(?:\[[ xX]\]\s*)?`?journey:`?\s*`?([a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*)`?\s*$/

const journeyRef = (journey: Pick<Journey, 'feature' | 'name'>): string => `${journey.feature}/${journey.name}`

function parseCheck(ref: string, text: string): JourneyCheck {
  const rows = ROWS_CHECK_RE.exec(text)
  if (rows !== null) return { kind: 'rows', min: Number(rows[1]) }
  if (text === 'banner none') return { kind: 'banner-none' }
  const section = SECTION_CHECK_RE.exec(text)
  if (section !== null) return { kind: 'section', name: section[1] ?? '' }
  const action = ACTION_CHECK_RE.exec(text)
  if (action !== null) return { kind: 'action', op: action[1] ?? '' }
  throw new Error(`${ref}: "${text}" is not a read-only check (rows >= N, banner none, section <name>, action <op>)`)
}

const describeCheck = (check: JourneyCheck): string => {
  if (check.kind === 'rows') return `rows >= ${check.min}`
  if (check.kind === 'banner-none') return 'banner none'
  return check.kind === 'section' ? `section ${check.name}` : `action ${check.op}`
}

/** The bullets under a feature file's `## Journeys` heading: `- <name>: <check>; <check>`. A file without the heading has none. */
export function parseJourneys(feature: string, text: string): Journey[] {
  const journeys: Journey[] = []
  let inJourneys = false
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (/^#{1,6}\s/.test(line)) inJourneys = /^##\s+Journeys\s*$/.test(line)
    if (!inJourneys || !line.startsWith('-')) continue
    const bullet = JOURNEY_BULLET_RE.exec(line)
    if (bullet === null) throw new Error(`${feature}: the Journeys bullet "${line}" is not "- <name>: <check>; <check>"`)
    const name = bullet[1] ?? ''
    const ref = `${feature}/${name}`
    journeys.push({ feature, name, checks: (bullet[2] ?? '').split(';').map((c) => parseCheck(ref, c.trim())) })
  }
  return journeys
}

/** The feature names among a feature-map directory's file names: each `<feature>.md` except the README. */
export const featureNamesOf = (files: readonly string[]): string[] =>
  files.filter((f) => f.endsWith('.md') && f !== 'README.md').map((f) => f.replace(/\.md$/, '')).sort()

/** The feature names of a feature-map directory on disk; none when the directory is missing. */
export function readFeatureNames(dir: string): string[] {
  return existsSync(dir) ? featureNamesOf(readdirSync(dir)) : []
}

/** Every journey of the feature map under `dir`, keyed by its `<feature>/<name>` ref. */
export function readJourneyMap(dir: string): Map<string, Journey> {
  const map = new Map<string, Journey>()
  for (const feature of readFeatureNames(dir)) {
    for (const journey of parseJourneys(feature, readFileSync(join(dir, `${feature}.md`), 'utf8'))) map.set(journeyRef(journey), journey)
  }
  return map
}

/** The `<feature>/<name>` ref of one `journey:` bullet line, or null when the line names none. */
export const journeyRefOfLine = (line: string): string | null => JOURNEY_ITEM_RE.exec(line)?.[1] ?? null

/** The `<feature>/<name>` refs of the `journey:` bullets under a body's `## Done when` heading, in order, backticked or plain. */
export function journeyRefsOf(body: string): string[] {
  const refs: string[] = []
  for (const line of doneWhenLines(body)) {
    const ref = journeyRefOfLine(line)
    if (ref !== null && !refs.includes(ref)) refs.push(ref)
  }
  return refs
}

/** A `journey:` bullet someone meant to run: its tag is backticked, as `done-check` reads an item, or a ref follows the tag. */
const JOURNEY_BULLET_LEAD_RE = /^\s*[-*]\s*(?:\[[ xX]\]\s*)?(?:`journey:`|`?journey:`?\s*`?[a-z0-9][a-z0-9-]*\/[a-z0-9])/

/** docketship#4779: the `journey:` bullets under a body's `## Done when` heading that name no ref `journeyRefOfLine` reads, such as a ref with words after it. */
export function unreadableJourneyLines(body: string): string[] {
  return doneWhenLines(body).filter((line) => JOURNEY_BULLET_LEAD_RE.test(line) && journeyRefOfLine(line) === null)
}

/** The refs in `body` whose feature is not in `features`. */
export function unknownJourneyRefs(body: string, features: ReadonlySet<string>): string[] {
  return journeyRefsOf(body).filter((ref) => !features.has(ref.split('/')[0] ?? ''))
}

/** Runs a journey's checks on a snapshot, in order; the first check that fails ends it. */
export function evaluateJourney(journey: Journey, snapshot: DriveSnapshot): { ok: boolean; detail: string } {
  for (const check of journey.checks) {
    const problem = failureOf(check, snapshot)
    if (problem !== null) return { ok: false, detail: `${describeCheck(check)}: ${problem}` }
  }
  return { ok: true, detail: journey.checks.map(describeCheck).join('; ') }
}

function failureOf(check: JourneyCheck, snapshot: DriveSnapshot): string | null {
  if (check.kind === 'rows') return snapshot.rows.length >= check.min ? null : `the page lists ${snapshot.rows.length} rows`
  if (check.kind === 'banner-none') return snapshot.banners.length === 0 ? null : `the page shows a banner: ${snapshot.banners.map((b) => b.kind).join(', ')}`
  if (check.kind === 'section') return snapshot.rows.some((r) => r.section === check.name) ? null : `no row sits in the ${check.name} section`
  return snapshot.rows.some((r) => r.actions.some((a) => a.op === check.op)) ? null : `no row offers the ${check.op} action`
}

const PullsSchema = z.array(z.object({ number: z.number().int() }))
const PrViewSchema = z.object({
  body: z.string().nullable().default(''),
  closingIssuesReferences: z.array(ClosingRefSchema).default([]),
})

/**
 * The `journey:` refs of the story that merge commit `sha` closes: the closing issues of the PR that holds the commit (the PR's own
 * body when it closes none), read from the repo of the current directory. No PR holds the commit: no refs.
 */
export function journeyRefsForSha(sha: string, gh: Pick<GitHubPort, 'runSync'>): string[] {
  const repo = gh.runSync(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']).stdout.trim()
  const pr = PullsSchema.parse(JSON.parse(gh.runSync(['api', `repos/${repo}/commits/${sha}/pulls`]).stdout))[0]
  if (pr === undefined) return []
  const view = PrViewSchema.parse(JSON.parse(gh.runSync(['pr', 'view', String(pr.number), '--repo', repo, '--json', 'body,closingIssuesReferences']).stdout))
  const bodies = sameRepoNumbers(view.closingIssuesReferences, repo).map((number) => gh.runSync(['api', `repos/${repo}/issues/${number}`, '--jq', '.body']).stdout.replace(/\n$/, ''))
  const refs: string[] = []
  for (const body of bodies.length > 0 ? bodies : [view.body ?? '']) {
    for (const ref of journeyRefsOf(body)) if (!refs.includes(ref)) refs.push(ref)
  }
  return refs
}

export interface LiveJourneyDeps {
  map: ReadonlyMap<string, Journey>
  /** The journey refs of the story under check. */
  refs(): Promise<string[]>
  /** One read of the live picker page; called once, and only when the story has a journey. */
  snapshot(): Promise<DriveSnapshot>
}

/** One result per ref. The page is read once and shared, so any number of journeys costs one browser launch. */
export async function runLiveJourneys(deps: LiveJourneyDeps): Promise<JourneyResult[]> {
  const refs = await deps.refs()
  if (refs.length === 0) return []
  let snapshot: DriveSnapshot
  try {
    snapshot = await deps.snapshot()
  } catch (error) {
    const detail = `cannot read the live page: ${errorMessage(error)}`
    return refs.map((ref) => ({ ref, ok: false, detail }))
  }
  return refs.map((ref) => {
    const journey = deps.map.get(ref)
    if (journey === undefined) return { ref, ok: false, detail: `the feature map has no journey ${ref}` }
    return { ref, ...evaluateJourney(journey, snapshot) }
  })
}
