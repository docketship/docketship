/**
 * docketship#2542: `docketship t3-links [--within <days>] [--json] [--notify] [--t3 <path>]` lists each T3 environment link's expiry and the command that renews it.
 * Exit 0 when no link expires within the window (7 days by default), 1 when one has expired or will, 2 on a bad argument, 3 when `t3 environment list`
 * cannot be read. docketship#2603: `--notify` also posts a notification on exit 1 or 3 (the scheduled job from `t3-links install` passes it).
 */
import { reportLinks, type LinkReport } from '../../core/t3-links.js'
import { errorMessage } from '../../util/errors.js'

interface T3LinksIo {
  out(line: string): void
  err(line: string): void
}

export interface T3LinksPorts {
  /** The stdout of `t3 environment list --json`, run with the `t3` at `t3Path` (the adapter finds one when omitted). Rejects when the command cannot run. */
  listEnvironments(t3Path?: string): Promise<string>
  now(): Date
  /** docketship#2603: posts a desktop notification (a macOS notification on Studio and Mini). Rejects when none can be posted. */
  notify(title: string, message: string): Promise<void>
}

const USAGE = 'usage: t3-links [--within <days>] [--json] [--notify] [--t3 <path>] | t3-links install [--hour <0-23>] [--t3 <path>]'
const DEFAULT_WITHIN_DAYS = 7
const PAIRING_HINT = 'pairing code: run `t3 auth pairing create --json --ttl 5m` on the machine the link points to, then run the renew command on this one'

function parse(args: readonly string[]): { within: number; json: boolean; notify: boolean; t3Path: string | undefined } | null {
  let within = DEFAULT_WITHIN_DAYS
  let json = false
  let notify = false
  let t3Path: string | undefined
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--json') json = true
    else if (arg === '--notify') notify = true
    else if (arg === '--within') {
      const value = args[++i]
      if (value === undefined || !/^\d+$/.test(value)) return null
      within = Number(value)
    } else if (arg === '--t3') {
      t3Path = args[++i]
      if (t3Path === undefined || t3Path === '') return null
    } else return null
  }
  return { within, json, notify, t3Path }
}

function describe(link: LinkReport): string[] {
  const state = link.expired
    ? `expired ${link.expiresAt} EXPIRED`
    : `expires ${link.expiresAt} (${link.daysLeft} days)${link.expiring ? ' EXPIRING' : ''}`
  return [`${link.label}: ${state}`, `  environment ${link.environmentId}, ${link.status ?? 'status unknown'}`, `  renew: ${link.renew}`]
}

/** docketship#2603: the notification for links inside the window, titled with the soonest expiry; the body names each link and how to renew it. */
function expiryNotification(links: readonly LinkReport[]): { title: string; message: string } {
  const flagged = links.filter((link) => link.expiring)
  const soonest = Math.min(...flagged.map((link) => link.daysLeft))
  const anyExpired = flagged.some((link) => link.expired)
  const title = anyExpired ? 'T3 link expired' : `T3 link expires in ${soonest} ${soonest === 1 ? 'day' : 'days'}`
  const lines = flagged.map((link) => (link.expired ? `${link.label} expired ${link.expiresAt.slice(0, 10)}` : `${link.label} expires ${link.expiresAt.slice(0, 10)}`))
  return { title, message: `${lines.join('; ')}. Run \`t3 auth pairing create --json --ttl 5m\` on the other machine, then \`docketship t3-links\` here for the renew command.` }
}

async function notifyOrReport(io: T3LinksIo, ports: T3LinksPorts, title: string, message: string): Promise<void> {
  try {
    await ports.notify(title, message)
  } catch (error) {
    io.err(`cannot post notification: ${errorMessage(error)}`)
  }
}

export async function t3LinksMain(args: string[], io: T3LinksIo, ports: T3LinksPorts): Promise<number> {
  const parsed = parse(args)
  if (!parsed) {
    io.err(USAGE)
    return 2
  }
  let raw: string
  try {
    raw = await ports.listEnvironments(parsed.t3Path)
  } catch (error) {
    io.err(`cannot read t3 environment list: ${errorMessage(error)}`)
    if (parsed.notify) await notifyOrReport(io, ports, 'T3 link check failed', `cannot read t3 environment list: ${errorMessage(error)}`)
    return 3
  }
  const report = reportLinks(raw, ports.now(), parsed.within)
  if (report === null) {
    io.err('t3 environment list --json did not print the expected JSON (a t3 older than the `environment` command prints none; run `t3 update`)')
    if (parsed.notify) await notifyOrReport(io, ports, 'T3 link check failed', 't3 environment list --json did not print the expected JSON; run `t3 update`')
    return 3
  }
  if (parsed.json) {
    io.out(JSON.stringify(report))
  } else if (report.links.length === 0) {
    io.out('no T3 environment links')
  } else {
    for (const link of report.links) for (const line of describe(link)) io.out(line)
    io.out(PAIRING_HINT)
  }
  if (report.expiring && parsed.notify) {
    const { title, message } = expiryNotification(report.links)
    await notifyOrReport(io, ports, title, message)
  }
  return report.expiring ? 1 : 0
}
