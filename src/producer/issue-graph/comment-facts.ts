// docketship#4200: the facts an issue's body and comments hold (status marker, brief, run step, report, repro), read by the GitHub graph (`packages/hub/src/github-read/github-source.ts`)
// and by the Linear adapter (`src/adapters/linear-tracker.ts`) through these one set of parsers. Pure: texts in, facts out.
import type { Marker, Report } from '../../core/model.js'
import { newestBrief, type Brief } from '../../core/brief.js'
import { newestRun, type RunPrState, type RunRead } from '../../core/run-step.js'
import { storyMarkerOf } from '../common/status-comment.js'
import { runPrKey } from './run-prs.js'
import type { Graph } from './schema.js'

/** #952: the first line of the comment a repro thread posts with its failing test. */
export const REPRO_HEADER = /^\s*\*\*Repro:\*\*/

export function markerOf(body: string, comments: readonly string[]): Marker | null {
  const parsed = storyMarkerOf(body, comments)
  if (parsed.kind !== 'valid') return null
  return { status: parsed.status, rawStatus: parsed.rawStatus, reason: parsed.reason, until: parsed.until, confirmedAt: parsed.confirmedAt ?? null, ...(parsed.refs === undefined ? {} : { refs: parsed.refs }), ...(parsed.thread === undefined ? {} : { thread: parsed.thread }) }
}

// #1075: the typed `docketship_report({ state, waitsOn, ref })` a thread leaves on the issue. The portable path (the
// alternative to a bridge-owned MCP tool every provider must expose): a fenced ```docketship_report {json}``` block or a
// `docketship_report: {json}` line. The newest one wins; a malformed payload is ignored and the prose fallback runs.
const REPORT_BLOCK = /```docketship_report\s*\n([\s\S]*?)```/gi
const REPORT_LINE = /^\s*docketship_report\s*:\s*(\{[^\n]*\})\s*$/gim
const REPORT_WORD = /docketship_report/i

/** docketship#3189: the newest brief comment as the `brief` field; no field when the comments hold none. */
export function briefOf(comments: readonly string[], at?: string): { brief?: Brief } {
  const brief = newestBrief(comments)
  return brief === null ? {} : { brief: at === undefined ? brief : { ...brief, at } }
}

/**
 * docketship#3257: the newest valid Run comment as the `run` field, with the state of the PR an `after-merge` step waits on.
 * `prs` are the PRs the item's own read lists (an issue's closing PRs, in the issue's repo `repo`); `held` is the graph's read of the PRs a step names that the story does not close (docketship#3274, keyed by the step's repo and PR number).
 * A PR merged into another branch than the step's base, or one neither read holds, has no state, and the gate stays closed on it.
 * `own` is a PR card's own number: a PR the hub holds as a card is open.
 */
export function runOf(comments: readonly string[], prs: ReadonlyArray<{ number: number; state: 'OPEN' | 'MERGED' | 'CLOSED'; baseRefName: string }>, repo: string, held: Graph['runPrs'], own?: number): { run?: RunRead } {
  const step = newestRun(comments)
  if (step === null) return {}
  let prState: RunPrState | null = null
  if (step.when.kind === 'after-merge') {
    const named = step.when.pr
    const base = step.when.base
    const listed = step.where.repo.toLowerCase() === repo.toLowerCase() ? prs.find((p) => p.number === named) : undefined
    const read = listed ?? held?.[runPrKey(step.where.repo, named)] ?? undefined
    if (own === named) prState = 'open'
    else if (read?.state === 'OPEN') prState = 'open'
    else if (read?.state === 'CLOSED') prState = 'closed'
    else if (read?.state === 'MERGED' && read.baseRefName === base) prState = 'merged'
  }
  return { run: { step, prState } }
}

export function reportOf(body: string, comments: readonly string[]): Report | null {
  // docketship#3327: both report shapes hold the word, so an issue without it skips the join and the two regexes (0.37 s of the 2026-11-13 profile).
  if (!REPORT_WORD.test(body) && !comments.some((comment) => REPORT_WORD.test(comment))) return null
  const text = [...comments, body].join('\n')
  let json: string | null = null
  for (const m of text.matchAll(REPORT_BLOCK)) if (m[1] !== undefined) json = m[1]
  for (const m of text.matchAll(REPORT_LINE)) if (m[1] !== undefined) json = m[1]
  if (json === null) return null
  try {
    const parsed: unknown = JSON.parse(json)
    if (typeof parsed !== 'object' || parsed === null) return null
    const r = parsed as { state?: unknown; waitsOn?: unknown; ref?: unknown; text?: unknown }
    if (r.state !== 'settled' && r.state !== 'waiting') return null
    return {
      state: r.state,
      waitsOn: typeof r.waitsOn === 'string' ? r.waitsOn : null,
      ref: typeof r.ref === 'string' ? r.ref : null,
      text: typeof r.text === 'string' ? r.text : null,
    }
  } catch {
    return null
  }
}
