// docketship#951: the decisions of `docketship verify-daily`, with no I/O. `classifyFeatures` sorts each mapped feature into one of four verdicts,
// `regressionBody` writes the issue a regression files, and `escapedDefects` finds the fix: PRs that landed within 7 days of the story they fix.
import type { AuditWindow } from '../audit/types.js'
import type { DriveSnapshot } from '../sandbox/drive-snapshot.js'
import { parseCovers } from './feature-map.js'
import { evaluateJourney, parseJourneys } from './journeys.js'

/** `drift`: the map is wrong. `harness`: the driver cannot reach working behavior. `regression`: the map and driver are fine and the picker fails the journey. */
type FeatureVerdict = 'pass' | 'drift' | 'harness' | 'regression'

export interface FeatureResult {
  feature: string
  verdict: FeatureVerdict
  detail: string
}

export interface FeatureFile {
  feature: string
  text: string
}

/** The row actions (the keys of `ACTION_SPEC`) and CLI subcommands (the `COMMANDS` table) of the checkout under test. */
export interface MapSource {
  actions: readonly string[]
  subcommands: readonly string[]
}

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60_000

function driftOf(file: FeatureFile, source: MapSource): string | null {
  const covers = parseCovers([{ file: file.feature, text: file.text }])
  const goneActions = covers.actions.filter((op) => !source.actions.includes(op))
  if (goneActions.length > 0) return `covers action ${goneActions.join(', ')}, which ACTION_SPEC in src/core/action-spec.ts does not list`
  const goneCommands = covers.subcommands.filter((command) => !source.subcommands.includes(command))
  if (goneCommands.length > 0) return `covers subcommand ${goneCommands.join(', ')}, which the COMMANDS table in src/cli/commands.ts does not list`
  return null
}

/** One result per feature file, in file order. Drift is checked first, so a wrong map is reported even when the page could not be read. */
export function classifyFeatures(input: { features: readonly FeatureFile[]; source: MapSource; snapshot: DriveSnapshot | { error: string } }): FeatureResult[] {
  return input.features.map((file): FeatureResult => {
    const drift = driftOf(file, input.source)
    if (drift !== null) return { feature: file.feature, verdict: 'drift', detail: drift }
    let journeys: ReturnType<typeof parseJourneys>
    try {
      journeys = parseJourneys(file.feature, file.text)
    } catch (error) {
      return { feature: file.feature, verdict: 'drift', detail: error instanceof Error ? error.message : String(error) }
    }
    if ('error' in input.snapshot) return { feature: file.feature, verdict: 'harness', detail: `cannot read the page: ${input.snapshot.error}` }
    if (journeys.length === 0) {
      return { feature: file.feature, verdict: 'harness', detail: 'no journey: the feature file has no "## Journeys" bullet, so the driver has nothing to run' }
    }
    const failed: string[] = []
    for (const journey of journeys) {
      const verdict = evaluateJourney(journey, input.snapshot)
      if (!verdict.ok) failed.push(`${journey.feature}/${journey.name}: ${verdict.detail}`)
    }
    if (failed.length > 0) return { feature: file.feature, verdict: 'regression', detail: failed.join('; ') }
    return { feature: file.feature, verdict: 'pass', detail: journeys.map((j) => `${j.feature}/${j.name}`).join(', ') }
  })
}

/** The line a regression issue carries so a later run finds it again: one marker per feature. */
export const regressionMarker = (feature: string): string => `<!-- verify-daily:${feature} -->`

export const regressionTitle = (result: FeatureResult, head: string): string => `verify-daily finds the ${result.feature} feature failing on develop ${head.slice(0, 7)}`

export function regressionBody(result: FeatureResult, head: string): string {
  return [
    `verify-daily drove the ${result.feature} feature on the develop head (${head.slice(0, 7)}) and a journey in verify/features/${result.feature}.md failed:`,
    '',
    result.detail,
    '',
    `Check the journey against the sandbox first. If the journey is wrong, or the fixture in src/sandbox/fixtures.ts no longer yields the row it reads, fix verify/features/${result.feature}.md or the fixture instead. Otherwise fix the picker so the journey passes. verify-daily files this issue once per feature and files no second one while this one is open.`,
    '',
    '## Done when',
    '',
    `- test: the ${result.feature} journey in verify/features/${result.feature}.md passes on develop in the next verify-daily run`,
    '',
    regressionMarker(result.feature),
  ].join('\n')
}

export interface MergedPr {
  number: number
  title: string
  body: string
  mergedAt: string
}

interface EscapedDefect {
  /** The `fix:` PR. */
  fix: number
  /** The PR it names, merged at most 7 days before the fix. */
  story: number
}

const FIX_TITLE_RE = /^fix(\([^)]*\))?!?:/i
const REF_RE = /#(\d+)/g
const CLOSES_RE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)/gi

const numbersIn = (text: string, re: RegExp): number[] => [...text.matchAll(re)].map((m) => Number(m[1]))

/**
 * The `fix:` PRs merged inside `window` that name a PR (by number) or an issue (by the PR that closes it) merged at most 7 days before. A PR never counts
 * for naming itself. The pairs are the escaped defects: a story merged with a defect that its fix PR then had to remove.
 */
export function escapedDefects(merged: readonly MergedPr[], window: AuditWindow): EscapedDefect[] {
  const byNumber = new Map(merged.map((pr) => [pr.number, pr]))
  const closedBy = new Map<number, MergedPr>()
  for (const pr of merged) for (const issue of numbersIn(`${pr.title}\n${pr.body}`, CLOSES_RE)) if (!closedBy.has(issue)) closedBy.set(issue, pr)
  const found: EscapedDefect[] = []
  for (const fix of merged) {
    if (!FIX_TITLE_RE.test(fix.title) || fix.mergedAt < window.since || fix.mergedAt >= window.until) continue
    for (const ref of new Set(numbersIn(`${fix.title}\n${fix.body}`, REF_RE))) {
      if (ref === fix.number) continue
      const story = byNumber.get(ref) ?? closedBy.get(ref)
      if (story === undefined || story.number === fix.number) continue
      const gap = Date.parse(fix.mergedAt) - Date.parse(story.mergedAt)
      if (gap < 0 || gap > SEVEN_DAYS_MS) continue
      if (!found.some((d) => d.fix === fix.number && d.story === story.number)) found.push({ fix: fix.number, story: story.number })
    }
  }
  return found
}
