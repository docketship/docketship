// docketship#3461. Wired as `docketship brief unbound [--config <path>]`. Reads the hub's needs-you rows and lists each card whose recommended brief option sends its text to the thread
// while the row offers a picker verb (`mark-reviewed`, `merge`, `close-pr`, `close`, `approve`). Prints "N unbound". Edits nothing.
import { dirname, join } from 'node:path'
import { needsYouRows } from './brief-backfill-cli.js'
import { questionsOf, RECOMMENDED } from '../../core/brief-options.js'
import { bindOption, BINDABLE_VERBS_BY_KIND } from '../../core/option-binding.js'
import { hubTargetOf, type HubTargetSource } from '../../config/env-file.js'
import { parseCommandArgs } from '../args.js'
import { ports } from '../../ports/index.js'
import { errorMessage } from '../../util/errors.js'

const USAGE = 'usage: docketship brief unbound [--config <path>]\n'
const ALL_VERBS: readonly string[] = [...BINDABLE_VERBS_BY_KIND.pr, ...BINDABLE_VERBS_BY_KIND.issue]

export interface UnboundIo extends HubTargetSource {
  out(text: string): void
  err(text: string): void
  /** Default: the global `fetch`. */
  fetch?: typeof fetch
}

interface HubRow {
  repo: string
  key?: string
  presentation?: { actions?: Array<{ op: string }>; decision?: { options?: Array<{ op: string; disabled?: string }>; questions?: Array<{ options: Array<{ label: string; op?: string }> }>; brief?: { options: string } } }
}

/** The recommended option's label when it sends text although the row offers a verb, with that verb; null otherwise. */
function unboundRecommendation(row: HubRow): { label: string; verb: string } | null {
  const decision = row.presentation?.decision
  if (decision === undefined) return null
  const structured = decision.questions?.[0]?.options
  const choices = structured !== undefined && structured.length > 0
    ? structured.map((o) => ({ label: o.label.replace(RECOMMENDED, ' ').trim(), recommended: RECOMMENDED.test(o.label), ...(o.op === undefined ? {} : { op: o.op }) }))
    : (questionsOf(decision.brief?.options ?? '')[0]?.choices ?? []).map((c) => ({ label: c.label, recommended: c.recommended === true }))
  const pick = choices.find((c) => c.recommended)
  if (pick === undefined) return null
  const offered = [...new Set([...(row.presentation?.actions ?? []).map((a) => a.op), ...(decision.options ?? []).map((o) => o.op)])].map((op) => ({ op }))
  const verb = offered.find((o) => ALL_VERBS.includes(o.op))
  if (verb === undefined || bindOption(pick, offered).kind === 'verb') return null
  return { label: pick.label, verb: verb.op }
}

/** Exit 0 when the listing finishes, 1 when the hub cannot be read, 2 on usage. */
export async function runBriefUnbound(argv: string[], io: UnboundIo): Promise<number> {
  const parsed = parseCommandArgs(argv, { options: {} }, io, USAGE)
  if (parsed === undefined) return 2
  const hub = hubTargetOf({ ...io, envFile: io.envFile ?? join(dirname(parsed.configPath), 'env') }, () => ports().env.all())
  if (hub === null) {
    io.err('no hub to read the cards from: set DOCKETSHIP_HUB_URL and DOCKETSHIP_API_TOKEN in the environment or the env file beside the bridge config\n')
    return 1
  }
  let rows: HubRow[]
  try {
    rows = await needsYouRows<HubRow>(hub.url.replace(/\/+$/, ''), hub.token, io.fetch ?? ports().env.fetch)
  } catch (error) {
    io.err(`the docketship hub is not readable at ${hub.url}: ${errorMessage(error)}\n`)
    return 1
  }
  let unbound = 0
  for (const row of rows) {
    const found = unboundRecommendation(row)
    if (found === null) continue
    unbound += 1
    io.out(`${row.key ?? row.repo}: "${found.label}" sends text; the row offers ${found.verb}\n`)
  }
  io.out(`${unbound} unbound\n`)
  return 0
}

export function briefUnboundMain(argv: string[]): Promise<number> {
  return runBriefUnbound(argv, { out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text) })
}
