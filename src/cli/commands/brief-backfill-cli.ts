// docketship#3244. Wired as `docketship brief backfill [--apply] [--config <path>]`. Reads the hub's needs-you rows, and for each row whose card carries a brief,
// converts that brief comment's prose Options into AskUserQuestion's `questions` (src/core/brief-options.ts) and appends the `docketship:questions` comment to it.
// Prints "N converted, M remaining". A run without `--apply` edits nothing and prints "N would convert, M remaining". A brief that already carries the comment counts as neither.
import { dirname, join } from 'node:path'
import { backfillBody } from '../../core/brief-options.js'
import { parseBriefComment } from '../../core/brief.js'
import { hubTargetOf, type HubTargetSource } from '../../config/env-file.js'
import { appWriteGh } from '../../github-app/app-write-gh.js'
import { parseCommandArgs } from '../args.js'
import type { GitHubPort } from '../../ports/index.js'
import { ports } from '../../ports/index.js'
import { ghPort } from '../../producer/issue-graph/fetch.js'
import { commentsOfGhOutput, issueCommentsArgs } from '../../producer/picker/issue-marker-write.js'
import { errorMessage } from '../../util/errors.js'

const USAGE = 'usage: docketship brief backfill [--apply] [--config <path>]\n'
const PAGE_SIZE = 500

export interface BackfillIo extends HubTargetSource {
  gh: Pick<GitHubPort, 'runSync'>
  /** docketship#5371: the `gh` a comment edit on `repo` is written with, given the env file the hub target came from; null writes nothing. Default: `gh`. A run without `--apply` never asks for it. */
  writeGh?: (repo: string, envFile: string) => Promise<Pick<GitHubPort, 'runSync'> | null>
  out(text: string): void
  err(text: string): void
  /** Default: the global `fetch`. */
  fetch?: typeof fetch
}

interface HubRow {
  repo: string
  key?: string
  presentation?: { decision?: { brief?: unknown } }
}

/** Every needs-you row the hub holds, paged (docketship#3454 reads them for `brief rewrite` too). */
export async function needsYouRows<Row = HubRow>(base: string, token: string, fetcher: typeof fetch): Promise<Row[]> {
  const rows: Row[] = []
  for (;;) {
    const res = await fetcher(`${base}/api/rows?section=needs-you&%24limit=${PAGE_SIZE}&%24skip=${rows.length}`, { headers: { authorization: `Bearer ${token}` } })
    if (!res.ok) throw new Error(`GET /api/rows answered ${res.status}`)
    const page = ((await res.json()) as { data: Row[] }).data
    rows.push(...page)
    if (page.length < PAGE_SIZE) return rows
  }
}

/** Exit 0 when the run finishes (even with briefs remaining), 1 when the hub or GitHub cannot be read, 2 on usage. */
export async function runBriefBackfill(argv: string[], io: BackfillIo): Promise<number> {
  const parsed = parseCommandArgs(argv, { options: { apply: { type: 'boolean' } } }, io, USAGE)
  if (parsed === undefined) return 2
  const apply = parsed.values.apply === true
  const envFile = io.envFile ?? join(dirname(parsed.configPath), 'env')
  const hub = hubTargetOf({ ...io, envFile }, () => ports().env.all())
  if (hub === null) {
    io.err('no hub to read the briefs from: set DOCKETSHIP_HUB_URL and DOCKETSHIP_API_TOKEN in the environment or the env file beside the bridge config\n')
    return 1
  }
  let rows: HubRow[]
  try {
    rows = await needsYouRows(hub.url.replace(/\/+$/, ''), hub.token, io.fetch ?? ports().env.fetch)
  } catch (error) {
    io.err(`the docketship hub is not readable at ${hub.url}: ${errorMessage(error)}\n`)
    return 1
  }
  const writers = new Map<string, Promise<Pick<GitHubPort, 'runSync'> | null>>()
  const writerFor = (repo: string): Promise<Pick<GitHubPort, 'runSync'> | null> => {
    const held = writers.get(repo) ?? (io.writeGh === undefined ? Promise.resolve(io.gh) : io.writeGh(repo, envFile))
    writers.set(repo, held)
    return held
  }
  let converted = 0
  let remaining = 0
  for (const row of rows) {
    if (row.presentation?.decision?.brief === undefined) continue
    const number = /#(\d+)$/.exec(row.key ?? '')?.[1]
    if (number === undefined) {
      remaining += 1
      io.out(`remaining ${row.key ?? row.repo}: the row key names no issue or PR number\n`)
      continue
    }
    const ref = `${row.repo}#${number}`
    const comments = commentsOfGhOutput(io.gh.runSync(issueCommentsArgs(row.repo, Number(number))).stdout)
    const comment = [...comments].reverse().find((c) => parseBriefComment(c.body) !== null)
    if (comment === undefined) {
      remaining += 1
      io.out(`remaining ${ref}: no brief comment inside the issue's comments\n`)
      continue
    }
    const result = backfillBody(comment.body)
    if (result.kind === 'has') continue
    if (result.kind === 'remaining') {
      remaining += 1
      io.out(`remaining ${ref}: ${result.reason}\n`)
      continue
    }
    if (apply) {
      const writer = await writerFor(row.repo)
      if (writer === null) {
        io.err(`brief backfill stopped at ${ref}: no App token for ${row.repo}, so nothing more was written\n`)
        return 1
      }
      writer.runSync(['api', '-X', 'PATCH', `repos/${row.repo}/issues/comments/${comment.id}`, '-f', `body=${result.body}`])
    }
    converted += 1
    io.out(`${apply ? 'converted' : 'would convert'} ${ref}\n`)
  }
  io.out(`${converted} ${apply ? 'converted' : 'would convert'}, ${remaining} remaining\n`)
  return 0
}

/** The `brief backfill` subcommand. docketship#5371: its comment edits are written as the App (`appWriteGh`); its reads stay on `gh`. */
export function briefBackfillMain(argv: string[], envFile?: string): Promise<number> {
  const err = (text: string): void => void process.stderr.write(text)
  return runBriefBackfill(argv, { gh: ghPort, writeGh: (repo, hubEnvFile) => appWriteGh(repo, ghPort, err, envFile ?? hubEnvFile), out: (text) => process.stdout.write(text), err })
}
