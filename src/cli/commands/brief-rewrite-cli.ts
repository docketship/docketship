// docketship#3454. Wired as `docketship brief rewrite [--apply] [--config <path>]`. Reads the hub's needs-you rows, runs the brief check's Recommendation rules on each card's brief
// (fewer than 2 options, no option marked `(Recommended)`, a Recommendation that does not open with the marked label), and sends each failing card's thread an instruction to rewrite
// its brief through the card's own text action (an answer thread for a settled thread, a reply for a live one). Prints "N rewritten, M remaining". A run without `--apply` sends nothing
// and prints "N would rewrite, M remaining". A card that takes no text, or whose instruction the hub refuses, counts as remaining with its reason.
import { dirname, join } from 'node:path'
import { needsYouRows } from './brief-backfill-cli.js'
import { rewriteInstruction, storedBriefProblems } from '../../core/brief-rewrite.js'
import { hubTargetOf, type HubTargetSource } from '../../config/env-file.js'
import { parseCommandArgs } from '../args.js'
import { ports } from '../../ports/index.js'
import { briefCommand } from '../../templates/templates.js'
import { errorMessage } from '../../util/errors.js'

const USAGE = 'usage: docketship brief rewrite [--apply] [--config <path>]\n'
const TEXT_OPS = ['answer-with-text', 'reply', 'thread-on-this']

export interface RewriteIo extends HubTargetSource {
  out(text: string): void
  err(text: string): void
  /** Default: the ports' `fetch`. */
  fetch?: typeof fetch
}

interface HubRow {
  repo: string
  key?: string
  presentation?: {
    actions?: Array<{ op: string; disabled?: string }>
    decision?: { brief?: { recommendation?: string; options?: string }; questions?: unknown }
  }
}

/** What a card's brief breaks: the problems for a brief with a Recommendation, none for a card with no brief. */
function problemsOf(row: HubRow): string[] {
  const decision = row.presentation?.decision
  return decision?.brief === undefined ? [] : storedBriefProblems(decision.brief, decision.questions)
}

/** Exit 0 when the run finishes (even with cards remaining), 1 when the hub cannot be read, 2 on usage. */
export async function runBriefRewrite(argv: string[], io: RewriteIo): Promise<number> {
  const parsed = parseCommandArgs(argv, { options: { apply: { type: 'boolean' } } }, io, USAGE)
  if (parsed === undefined) return 2
  const apply = parsed.values.apply === true
  const hub = hubTargetOf({ ...io, envFile: io.envFile ?? join(dirname(parsed.configPath), 'env') }, () => ports().env.all())
  if (hub === null) {
    io.err('no hub to read the cards from: set DOCKETSHIP_HUB_URL and DOCKETSHIP_API_TOKEN in the environment or the env file beside the bridge config\n')
    return 1
  }
  const base = hub.url.replace(/\/+$/, '')
  const fetcher = io.fetch ?? ports().env.fetch
  let rows: HubRow[]
  try {
    rows = await needsYouRows<HubRow>(base, hub.token, fetcher)
  } catch (error) {
    io.err(`the docketship hub is not readable at ${hub.url}: ${errorMessage(error)}\n`)
    return 1
  }
  const failing = rows.map((row) => ({ row, problems: problemsOf(row) })).filter((f) => f.problems.length > 0)
  let rewritten = 0
  let remaining = 0
  for (const { row, problems } of failing) {
    const ref = row.key ?? row.repo
    const offered = row.presentation?.actions ?? []
    const action = TEXT_OPS.flatMap((op) => offered.filter((a) => a.op === op && a.disabled === undefined)).at(0)
    if (action === undefined || row.key === undefined) {
      remaining += 1
      io.out(`remaining ${ref}: the card takes no text (it offers ${offered.map((a) => a.op).join(', ') || 'no actions'}); ${problems.join('; ')}\n`)
      continue
    }
    if (apply) {
      const res = await fetcher(`${base}/api/rows/${encodeURIComponent(row.key)}:${action.op}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${hub.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ text: rewriteInstruction(row.key, problems, briefCommand()) }),
      })
      if (!res.ok) {
        remaining += 1
        io.out(`remaining ${ref}: the hub answered ${res.status}\n`)
        continue
      }
    }
    rewritten += 1
    io.out(`${apply ? 'sent the rewrite to' : 'would send the rewrite to'} ${ref} (${action.op}): ${problems.join('; ')}\n`)
  }
  io.out(`${rows.length} needs-you cards read\n${failing.length} carry a brief that breaks the rule\n${rewritten} ${apply ? 'rewritten' : 'would rewrite'}, ${remaining} remaining\n`)
  return 0
}

export function briefRewriteMain(argv: string[]): Promise<number> {
  return runBriefRewrite(argv, { out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text) })
}
