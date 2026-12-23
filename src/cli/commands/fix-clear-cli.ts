// docketship#2885: `docketship fix-clear <owner/repo>` evaluates epic #1602's clear-day condition: on a day with 20 or more develop merges,
// the Fix section holds no row whose only reason is a conflict or a red check that a Fix thread can clear. It reads the hub's rows and
// `gh`'s merge count itself, so the epic's day half needs no the owner comment.
import { classifyFixNote } from '../../core/red-card.js'
import { hubTargetOf, type HubTargetSource } from '../../config/env-file.js'
import type { GitHubPort } from '../../ports/index.js'
import { ghPort } from '../../producer/issue-graph/fetch.js'
import { ports } from '../../ports/index.js'
import { errorMessage } from '../../util/errors.js'

export interface FixClearIo extends HubTargetSource {
  /** Used for the hub reads. Default: the ports' `fetch`. */
  fetch?: typeof fetch
  gh: Pick<GitHubPort, 'runSync'>
  out(text: string): void
  err(text: string): void
  /** The clock the run day is read from; absent means the system clock. */
  now?(): Date
}

const USAGE = 'usage: docketship fix-clear <owner/repo>\n'
/** A day with this many develop merges is one the Fix section is a fair test on (epic #1602's `## Done when`). */
const MIN_MERGES = 20
const PAGE_SIZE = 1000
const HUB_TIMEOUT_MS = 10_000
/** The reasons on a red PR that a Fix thread clears: a failed check or a merge conflict. */
const CLEARABLE = new Set(['checks', 'conflict'])

/** The Fix-note classes (`classifyFixNote`) whose Fix waits on a person, on the launch cap, on a spent relaunch, on a provider quota (docketship#5439), on a Claude sign-in (docketship#5521) or on the new-PR wait (docketship#342): a Fix thread alone does not clear the row (docketship#3260, `reqts/auto-fix.md`). */
const GATED_NOTE_KINDS = new Set(['story-wait', 'spent', 'attempts-spent', 'asked-james', 'asked-person', 'pr-label', 'done-when-rewrite', 'relaunch-lost', 'merge-held', 'hygiene-one-fix', 'quota', 'auth', 'new-pr-wait'])

interface BlockingRow {
  ref: string
  reasons: string[]
  /** True when the row's thread is live and asking a question (docketship#329), or the row's Fix note says a person (a held or blocked story, a merge hold the Fix asked the owner to press or one that stops the escalated Fix, a person the Fix ended waiting on) or the spent launch cap gates its Fix. A provider quota end gates it too (docketship#5439), and so does a Claude authentication end (docketship#5521). */
  gated: boolean
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * docketship#329: a row whose thread is live and asking a question waits on that answer, and the Fix scan launches nothing on a busy row (src/launch/autostart.ts),
 * so it writes the row no note. A question that quotes the hub's credential 403 still sorts the card into the `fix` lane (src/core/present.ts).
 */
const isAsking = (state: unknown): boolean => isRecord(state) && state.kind === 'busy' && isRecord(state.work) && state.work.kind === 'asking'

/** A needs-you Fix row for a PR whose reasons are all clearable and whose base is no other open PR's branch; null for every other row. `gated` marks the row `fixNote` says a person or the launch cap holds. */
function blockingOf(row: unknown): BlockingRow | null {
  if (!isRecord(row) || row.kind !== 'pr' || typeof row.key !== 'string') return null
  const presentation = row.presentation
  if (!isRecord(presentation) || presentation.section !== 'needs-you' || presentation.need !== 'fix') return null
  const state = row.state
  const facts = isRecord(state) ? state.facts : undefined
  if (!isRecord(facts) || facts.kind !== 'red' || !Array.isArray(facts.why) || facts.why.length === 0) return null
  // A stacked PR's Fix waits for its base to merge (epic #1602, "A PR whose base is another open PR's branch gets no Fix until that base merges").
  if (facts.stackedOn !== undefined) return null
  const reasons = facts.why.filter((w): w is string => typeof w === 'string')
  if (reasons.length !== facts.why.length || !reasons.every((r) => CLEARABLE.has(r))) return null
  const note = typeof row.fixNote === 'string' ? row.fixNote : null
  return { ref: row.key.replace(/^[a-z]+:/, ''), reasons, gated: GATED_NOTE_KINDS.has(classifyFixNote(note).kind) || isAsking(state) }
}

async function readRows(hub: { url: string; token: string }, fetcher: typeof fetch): Promise<unknown[]> {
  const base = hub.url.replace(/\/+$/, '')
  const rows: unknown[] = []
  for (;;) {
    let res: Response
    try {
      res = await fetcher(`${base}/api/rows?%24limit=${PAGE_SIZE}&%24skip=${rows.length}`, { headers: { authorization: `Bearer ${hub.token}` }, signal: AbortSignal.timeout(HUB_TIMEOUT_MS) })
    } catch (error) {
      throw new Error(`the docketship hub is not reachable at ${base}: ${errorMessage(error)}`)
    }
    if (!res.ok) throw new Error(`the docketship hub at ${base} answered ${res.status} to /api/rows`)
    const page: unknown = await res.json()
    if (!isRecord(page) || !Array.isArray(page.data)) throw new Error(`the docketship hub at ${base} sent a /api/rows body with no data array`)
    rows.push(...page.data)
    if (page.data.length === 0 || typeof page.total !== 'number' || rows.length >= page.total) return rows
  }
}

function developMerges(repo: string, day: string, gh: Pick<GitHubPort, 'runSync'>): number {
  const out = gh.runSync(['pr', 'list', '--repo', repo, '--state', 'merged', '--base', 'develop', '--search', `merged:>=${day}`, '--json', 'number', '--limit', '500']).stdout
  const parsed: unknown = JSON.parse(out)
  if (!Array.isArray(parsed)) throw new Error(`gh pr list for ${repo} did not answer a list`)
  return parsed.length
}

/** 0: no blocking Fix row. 1: at least one. 2: usage. 3: the hub or gh did not answer, so nothing is known. */
export async function runFixClear(argv: string[], io: FixClearIo): Promise<number> {
  const [repo, ...extra] = argv
  if (repo === undefined || extra.length > 0 || !/^[^/\s]+\/[^/\s]+$/.test(repo)) {
    io.err(`${USAGE}`)
    return 2
  }
  const day = (io.now?.() ?? new Date(ports().clock.now())).toISOString().slice(0, 10)
  const hub = hubTargetOf(io, () => ports().env.all())
  if (hub === null) {
    io.err('no docketship hub is configured (set DOCKETSHIP_HUB_URL and DOCKETSHIP_API_TOKEN)\n')
    return 3
  }
  let merges: number
  let blocking: BlockingRow[]
  let gated: BlockingRow[]
  try {
    const fetcher: typeof fetch = io.fetch ?? ((url, init) => ports().env.fetch(url, init))
    const redRows = (await readRows(hub, fetcher)).flatMap((row) => blockingOf(row) ?? [])
    blocking = redRows.filter((row) => !row.gated)
    gated = redRows.filter((row) => row.gated)
    merges = developMerges(repo, day, io.gh)
  } catch (error) {
    io.err(`fix-clear could not read: ${errorMessage(error)}\n`)
    return 3
  }
  io.out(`develop merges on ${day} (UTC): ${merges}\n`)
  io.out(`Fix rows a Fix thread can clear: ${blocking.length}\n`)
  if (gated.length > 0) io.out(`Fix rows gated on a person or the launch cap, not counted: ${gated.length}\n`)
  for (const row of blocking) io.out(`- ${row.ref}: ${row.reasons.join(', ')}\n`)
  if (blocking.length > 0) {
    io.out('fix-clear: not clear\n')
    return 1
  }
  io.out(merges >= MIN_MERGES ? `fix-clear: clear on a ${merges}-merge day\n` : `fix-clear: quiet day (${merges} develop merges, ${MIN_MERGES} needed)\n`)
  return 0
}

/** The `fix-clear` subcommand of `docketship`, against the real hub and `gh`. */
export async function fixClearMain(argv: string[]): Promise<number> {
  return runFixClear(argv, { gh: ghPort, out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text) })
}
