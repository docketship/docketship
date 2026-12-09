// docketship#3248. Wired as `docketship close-claimed-audit [--days <n>] [--journal <file>]`.
// Lists every story the hub's `close-claimed` rule closed in the last N days (default 14) with the claiming thread's branch and launch record, then prints
// "N closed by a non-claimant, M by a claimant". It reopens nothing; the list goes to the owner. Without `--journal` it reads the hub's journal
// (`GET /api/journal?rule=close-claimed&format=jsonl`, hub settings from `DOCKETSHIP_HUB_URL` and `DOCKETSHIP_HUB_TOKEN` or `~/.config/docketship/env`).
import { readFileSync } from 'node:fs'
import { JournalEventSchema } from '../../../packages/hub/src/journal-event.js'
import { closedByClaim, type CloseClaimedEvent } from '../../core/close-claimed-audit.js'
import { hubTargetOf, type HubTargetSource } from '../../config/env-file.js'
import { ports } from '../../ports/index.js'
import { errorMessage } from '../../util/errors.js'

const USAGE = 'usage: docketship close-claimed-audit [--days <n>] [--journal <file>]'
const DAY_MS = 24 * 60 * 60 * 1000
const HUB_TIMEOUT_MS = 30_000

export interface CloseClaimedAuditIo extends HubTargetSource {
  out(text: string): void
  err(text: string): void
  /** The journal file's text. Default: the file on disk. */
  readJournal?(path: string): string
  /** Used for the hub read. Default: the ports' `fetch`. */
  fetch?: typeof fetch
  /** The clock the window is read from. Default: the ports' clock. */
  now?(): Date
}

interface Parsed {
  days: number
  journal: string | null
}

function parseArgs(args: readonly string[]): Parsed | null {
  const out: Parsed = { days: 14, journal: null }
  for (let i = 0; i < args.length; i += 1) {
    const value = args[i + 1]
    if ((args[i] === '--days' || args[i] === '--journal') && value !== undefined && !value.startsWith('--')) {
      i += 1
      if (args[i - 1] === '--days') out.days = Number(value)
      else out.journal = value
    } else return null
  }
  return Number.isInteger(out.days) && out.days > 0 ? out : null
}

async function readHubJournal(io: CloseClaimedAuditIo, sinceIso: string): Promise<string> {
  const hub = hubTargetOf(io, () => ports().env.all())
  if (hub === null) throw new Error('no docketship hub is configured (set DOCKETSHIP_HUB_URL and DOCKETSHIP_API_TOKEN) and no --journal file was given')
  const base = hub.url.replace(/\/+$/, '')
  const fetcher: typeof fetch = io.fetch ?? ((url, init) => ports().env.fetch(url, init))
  const res = await fetcher(`${base}/api/journal?rule=close-claimed&format=jsonl&since=${encodeURIComponent(sinceIso)}&limit=10000`, { headers: { authorization: `Bearer ${hub.token}` }, signal: AbortSignal.timeout(HUB_TIMEOUT_MS) })
  if (!res.ok) throw new Error(`the docketship hub at ${base} answered ${res.status} to /api/journal`)
  return res.text()
}

export async function closeClaimedAuditMain(args: string[], io: CloseClaimedAuditIo): Promise<number> {
  const parsed = parseArgs(args)
  if (parsed === null) {
    io.err(USAGE)
    return 2
  }
  const nowMs = (io.now?.() ?? new Date(ports().clock.now())).getTime()
  const sinceMs = nowMs - parsed.days * DAY_MS
  let events: CloseClaimedEvent[]
  try {
    const text = parsed.journal === null ? await readHubJournal(io, new Date(sinceMs).toISOString()) : (io.readJournal ?? ((path: string) => readFileSync(path, 'utf8')))(parsed.journal)
    events = text.split('\n').flatMap((line) => {
      if (line.trim() === '') return []
      try {
        const event = JournalEventSchema.safeParse(JSON.parse(line))
        return event.success ? [event.data] : []
      } catch {
        return []
      }
    })
  } catch (error) {
    io.err(`close-claimed-audit: cannot read the journal: ${errorMessage(error)}`)
    return 1
  }
  const closed = closedByClaim(events, sinceMs)
  for (const c of closed) {
    io.out(`${c.subject}\tclosed ${c.closedAt}\tthread ${c.threadId}\tbranch ${c.branch ?? '(none recorded)'}\tlaunch record ${c.launchKinds.length === 0 ? 'none' : c.launchKinds.join(',')}\t${c.claimant ? 'claimant' : 'NON-CLAIMANT'}`)
  }
  const non = closed.filter((c) => !c.claimant).length
  io.out(`${non} closed by a non-claimant, ${closed.length - non} by a claimant`)
  return 0
}
