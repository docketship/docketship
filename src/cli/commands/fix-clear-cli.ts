// docketship#2885: `docketship fix-clear <owner/repo>` evaluates epic #1602's clear-day condition: on a day with 20 or more develop merges,
// the Fix section holds no row whose only reason is a conflict or a red check that a Fix thread can clear. It reads the hub's rows and
// `gh`'s merge count itself, so the epic's day half needs no the owner comment.
import { blockingOf, countMerges, mergeListArgs, MIN_MERGES, type BlockingRow } from '../../core/fix-clear.js'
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
const PAGE_SIZE = 1000
const HUB_TIMEOUT_MS = 10_000

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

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
  return countMerges(repo, gh.runSync(mergeListArgs(repo, day)).stdout)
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
