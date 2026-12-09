// docketship#4094, #4162: `docketship scorecard backfill [--since <N>d] [--until <ISO time>] [--dry-run] [--config <path>]` asks the running hub to re-read every open PR row it serves and store
// `ext.humanCommits` (`POST /api/scorecard:backfill`). The hub does the read and the write, so the rows change in the process that holds them and its `onCommit` listeners fire.
// A merged or closed PR leaves no `prs` row (the hub tombstones it), so `--since` bounds no PR row.
// docketship#4095: the same request names the day-row window (`--since` days ending at `--until`, default now), and the hub writes the scorecard's day rows for it from the ledger rows, each repo's
// closed PRs and the row log's day files. An event the hub or an earlier run counted adds nothing, so a second run over the same window prints `wrote 0 day rows`.
import { dirname, join } from 'node:path'
import { parseCommandArgs } from '../args.js'
import { hubTargetOf, type HubTargetSource } from '../../config/env-file.js'
import { ports } from '../../ports/index.js'
import { errorMessage } from '../../util/errors.js'
import { z } from 'zod'

const USAGE = 'usage: docketship scorecard backfill [--since <N>d] [--until <ISO time>] [--dry-run] [--config <path>]\n'

const AnswerSchema = z.object({ read: z.number(), wrote: z.number(), dayRows: z.number(), failed: z.array(z.string()) })

export interface ScorecardIo extends HubTargetSource {
  out(text: string): void
  err(text: string): void
  /** Default: the global `fetch`. */
  fetch?: typeof fetch
}

/** 0: done. 1: a bad flag, no hub configured, or the hub did not answer. 2: usage. 3: the hub could not read some PRs. */
export async function runScorecardBackfill(argv: string[], io: ScorecardIo): Promise<number> {
  const parsed = parseCommandArgs(argv, { options: { since: { type: 'string' }, until: { type: 'string' }, 'dry-run': { type: 'boolean' } }, allowPositionals: true }, io, USAGE)
  if (parsed === undefined) return 1
  const { configPath, positionals, values } = parsed
  const until = typeof values.until === 'string' ? Date.parse(values.until) : undefined
  if (positionals[0] !== 'backfill' || positionals.length !== 1 || typeof values.since !== 'string' || !/^\d+d$/.test(values.since) || (until !== undefined && !Number.isFinite(until))) {
    io.err(USAGE)
    return 2
  }
  const hub = hubTargetOf({ ...io, envFile: io.envFile ?? join(dirname(configPath), 'env') }, () => ports().env.all())
  if (hub === null) {
    io.err('no hub to backfill: set DOCKETSHIP_HUB_URL and DOCKETSHIP_API_TOKEN in the environment or the env file beside the bridge config\n')
    return 1
  }
  const dryRun = values['dry-run'] === true
  const base = hub.url.replace(/\/+$/, '')
  let answer: z.infer<typeof AnswerSchema>
  try {
    const res = await (io.fetch ?? ports().env.fetch)(`${base}/api/scorecard:backfill`, {
      method: 'POST',
      headers: { authorization: `Bearer ${hub.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(dryRun ? { dryRun: true } : { ...(Number.parseInt(values.since, 10) > 0 ? { sinceDays: Number.parseInt(values.since, 10) } : {}), ...(until === undefined ? {} : { until: new Date(until).toISOString() }) }),
    })
    if (!res.ok) {
      const message = z.object({ message: z.string() }).safeParse(await res.json().catch(() => null))
      io.err(`the hub at ${base} answered ${res.status}${message.success ? `: ${message.data.message}` : ''}\n`)
      return 1
    }
    answer = AnswerSchema.parse(await res.json())
  } catch (error) {
    io.err(`the docketship hub did not answer the backfill at ${base}: ${errorMessage(error)}\n`)
    return 1
  }
  io.out(dryRun ? `dry run: would re-read ${answer.read} PRs, 0 writes\n` : `re-read ${answer.read} PRs, wrote ${answer.wrote} humanCommits\nwrote ${answer.dayRows} day rows\n`)
  for (const line of answer.failed) io.err(`not read: ${line}\n`)
  return answer.failed.length === 0 ? 0 : 3
}

/** The `scorecard` subcommand of `docketship`, against the hub the bridge config and env file name. */
export async function scorecardMain(argv: string[]): Promise<number> {
  return runScorecardBackfill(argv, { out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text) })
}
