// docketship#408 (reqts/audit-scores.md, "Scores"): the four audit scores whose source is beyond GitHub, as functions of what the source reports. No I/O.
// cloud-cost reads a billing total, tool-wait reads Claude Code transcript lines, eval-pass reads the night's eval summary, slop-matches reads a pattern catalog and a knip report.
// A repo with no source for a score gets no row for it; every function here returns null or an empty result for that case, never a zero.
import { dayOf } from './scorecard.ts'
import type { AuditScoreRow } from './audit-scores.ts'
import type { EvalNightReport } from './eval-scores.ts'

const emptyRow = (repo: string, now: Date, metric: AuditScoreRow['metric']): AuditScoreRow => ({ repo, day: dayOf(now.toISOString()), metric, hits: 0, total: 0, sumMs: 0 })

/** The `cloud-cost` row: month-to-date dollars, held as whole cents in `total` so the column stays an integer. */
export const cloudCostRow = (repo: string, now: Date, dollars: number): AuditScoreRow => ({ ...emptyRow(repo, now, 'cloud-cost'), total: Math.round(dollars * 100) })

/** The `eval-pass` row of a night: passed trials over conclusive trials, summed across its cases. A night with no score, or with no conclusive trial, has none. */
export function evalPassRow(repo: string, now: Date, night: EvalNightReport | undefined): AuditScoreRow | null {
  if (night === undefined || night.kind !== 'scored') return null
  const conclusive = night.cases.reduce((sum, c) => sum + c.conclusive, 0)
  if (conclusive === 0) return null
  return { ...emptyRow(repo, now, 'eval-pass'), hits: night.cases.reduce((sum, c) => sum + c.passed, 0), total: conclusive }
}

/** The `slop-matches` row: catalog matches plus knip findings. */
export const slopRow = (repo: string, now: Date, matches: number): AuditScoreRow => ({ ...emptyRow(repo, now, 'slop-matches'), total: matches })

/** The `tool-wait` row of one run: `calls` finished tool calls that waited `waitMs` in all. */
export const toolWaitRow = (repo: string, now: Date, wait: { calls: number; waitMs: number }): AuditScoreRow => ({ ...emptyRow(repo, now, 'tool-wait'), total: wait.calls, sumMs: wait.waitMs })

/** A registry repo as the transcript reader attributes by: its `owner/name` and the checkout it works in. */
interface CheckoutOf {
  repo: string
  dir?: string
}

/** The repo whose checkout holds `cwd`: the checkout itself, one of its `.worktrees/`, or a T3 worktree at `.t3/worktrees/<checkout name>/`. The longest matching checkout wins, so `/work/app-other` is not `/work/app`. */
export function repoOfCwd(cwd: string, repos: readonly CheckoutOf[]): string | null {
  let best: { repo: string; length: number } | null = null
  for (const { repo, dir } of repos) {
    if (dir === undefined || dir === '') continue
    const base = dir.slice(dir.lastIndexOf('/') + 1)
    const inside = cwd === dir || cwd.startsWith(`${dir}/`) || cwd.includes(`/.t3/worktrees/${base}/`)
    if (inside && (best === null || dir.length > best.length)) best = { repo, length: dir.length }
  }
  return best === null ? null : best.repo
}

/** A tool call the agent sent and has no answer to yet. */
interface OpenCall {
  at: string
  name: string
}

/** Where one transcript file was read to, what it still waits on, and the repo its working directory belongs to (`undefined`: no line with a working directory yet; `null`: none of the registry's repos). */
export interface TranscriptCursor {
  offset: number
  open: Record<string, OpenCall>
  repo: string | null | undefined
}

export const NEW_CURSOR: TranscriptCursor = { offset: 0, open: {}, repo: undefined }

/** A wait on a person or on a subagent is not a tool's latency. A subagent's own tool calls sit in its own transcript file. */
const NOT_A_TOOL_WAIT: ReadonlySet<string> = new Set(['AskUserQuestion', 'Agent', 'Task', 'ExitPlanMode', 'ScheduleWakeup'])
const MAX_OPEN_CALLS = 500

const asRecord = (value: unknown): Record<string, unknown> | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null)

/**
 * Reads the transcript text written after `cursor.offset` (`chunk`). Only whole lines are read: a half-written last line stays for the next run, and `cursor.offset` moves by the bytes of the lines read.
 * A tool call is its `tool_use` block's timestamp to its `tool_result` block's. A call still open at the end of `chunk` stays in the cursor for the run that reads its answer.
 */
export function scanTranscript(chunk: string, cursor: TranscriptCursor, repos: readonly CheckoutOf[]): { cursor: TranscriptCursor; calls: number; waitMs: number } {
  const end = chunk.lastIndexOf('\n') + 1
  const open: Record<string, OpenCall> = { ...cursor.open }
  let repo = cursor.repo
  let calls = 0
  let waitMs = 0
  for (const line of chunk.slice(0, end).split('\n')) {
    if (line.trim() === '') continue
    let event: Record<string, unknown> | null
    try {
      event = asRecord(JSON.parse(line))
    } catch {
      continue
    }
    if (event === null) continue
    if (repo === undefined && typeof event.cwd === 'string') repo = repoOfCwd(event.cwd, repos)
    const content = asRecord(event.message)?.content
    const at = typeof event.timestamp === 'string' ? event.timestamp : null
    if (!Array.isArray(content) || at === null) continue
    for (const block of content) {
      const b = asRecord(block)
      if (b === null) continue
      if (b.type === 'tool_use' && typeof b.id === 'string') open[b.id] = { at, name: typeof b.name === 'string' ? b.name : '' }
      if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
        const started = open[b.tool_use_id]
        if (started === undefined) continue
        delete open[b.tool_use_id]
        const wait = Date.parse(at) - Date.parse(started.at)
        if (!NOT_A_TOOL_WAIT.has(started.name) && Number.isFinite(wait) && wait >= 0) {
          calls += 1
          waitMs += wait
        }
      }
    }
  }
  for (const id of Object.keys(open).slice(0, Math.max(0, Object.keys(open).length - MAX_OPEN_CALLS))) delete open[id]
  return { cursor: { offset: cursor.offset + Buffer.byteLength(chunk.slice(0, end)), open, repo }, calls, waitMs }
}

/** One pattern of the slop catalog, as a `rg` regular expression. */
interface SlopPattern {
  id: string
  pattern: string
  why: string
}

/**
 * The first slop catalog: patterns that mark code written to look finished. `rg` counts each match in the repo's TypeScript and JavaScript files outside tests, `node_modules` and `dist`.
 * A repo adds nothing here; the catalog ships with docketship and counts the same way in every repo.
 */
export const SLOP_CATALOG: readonly SlopPattern[] = [
  { id: 'ts-suppress', pattern: '@ts-(ignore|nocheck)', why: 'a type error silenced rather than fixed' },
  { id: 'any-type', pattern: '(: any\\b|as any\\b|<any>)', why: 'a type given up on' },
  { id: 'double-cast', pattern: 'as unknown as ', why: 'a cast that bypasses the checker' },
  { id: 'empty-catch', pattern: 'catch\\s*(\\([^)]*\\))?\\s*\\{\\s*\\}', why: 'an error swallowed with no handling' },
  { id: 'blanket-disable', pattern: '/\\*\\s*eslint-disable\\s*\\*/', why: 'every lint rule off for a file' },
  { id: 'narrating-comment', pattern: '//\\s*(Helper|Utility)( function| method)? (to|that|for) ', why: 'a comment that restates the name below it' },
  { id: 'unfinished', pattern: '(TODO|FIXME): (implement|add|handle|finish)', why: 'a stub left in shipped code' },
  { id: 'chat-leftover', pattern: "(Certainly!|As an AI|Here's the)", why: 'assistant chat text pasted into a source file' },
]

/** Files the catalog scan reads: the globs `rg` takes with `-g`. */
export const SLOP_GLOBS: readonly string[] = ['*.ts', '*.tsx', '*.js', '*.jsx', '*.mjs', '!**/node_modules/**', '!**/dist/**', '!**/.worktrees/**', '!**/*.test.*', '!**/*.spec.*']

/** The matches `rg --count-matches` printed, one `<path>:<count>` line per file; a file with no match has no line. */
export function sumRgCounts(stdout: string): number {
  let total = 0
  for (const line of stdout.split('\n')) {
    const count = Number(line.slice(line.lastIndexOf(':') + 1))
    if (line.includes(':') && Number.isInteger(count) && count > 0) total += count
  }
  return total
}

/**
 * The findings in knip's `--reporter json` output: its unused files plus every list under each file's issue entry (unused exports, types, dependencies...). Null when the text is not that report.
 * A non-array value under an issue entry (the file's own name) is not a finding.
 */
export function knipFindingCount(stdout: string): number | null {
  let report: Record<string, unknown> | null
  try {
    report = asRecord(JSON.parse(stdout))
  } catch {
    return null
  }
  if (report === null) return null
  const files = Array.isArray(report.files) ? report.files.length : 0
  const issues = Array.isArray(report.issues) ? report.issues : []
  let findings = files
  for (const issue of issues) {
    const entry = asRecord(issue)
    if (entry !== null) for (const value of Object.values(entry)) if (Array.isArray(value)) findings += value.length
  }
  return findings
}
