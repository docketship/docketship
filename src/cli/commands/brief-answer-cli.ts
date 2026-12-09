// docketship#3834. Wired as `docketship brief answer [--config <path>]`. Asks the hub to run the answer pass's recommended-option rule over every open story or PR thread question it takes, outside the owner-only list
// (`POST /api/asks:backfill`): a question with an option marked `(Recommended)` is answered with it, one without stays on the Needs page as a broken brief, and each writes a `brief-defect` record.
// Prints "N answered, M remaining".
import { dirname, join } from 'node:path'
import { hubTargetOf, type HubTargetSource } from '../../config/env-file.js'
import { parseCommandArgs } from '../args.js'
import { ports } from '../../ports/index.js'
import { errorMessage } from '../../util/errors.js'

const USAGE = 'usage: docketship brief answer [--config <path>]\n'

export interface AnswerBackfillIo extends HubTargetSource {
  out(text: string): void
  err(text: string): void
  /** Default: the ports' `fetch`. */
  fetch?: typeof fetch
}

/** Exit 0 when the hub ran the backfill, 1 when it could not be reached or refused, 2 on usage. */
export async function runBriefAnswer(argv: string[], io: AnswerBackfillIo): Promise<number> {
  const parsed = parseCommandArgs(argv, { options: {} }, io, USAGE)
  if (parsed === undefined) return 2
  const hub = hubTargetOf({ ...io, envFile: io.envFile ?? join(dirname(parsed.configPath), 'env') }, () => ports().env.all())
  if (hub === null) {
    io.err('no hub to answer on: set DOCKETSHIP_HUB_URL and DOCKETSHIP_API_TOKEN in the environment or the env file beside the bridge config\n')
    return 1
  }
  const fetcher = io.fetch ?? ports().env.fetch
  try {
    const res = await fetcher(`${hub.url.replace(/\/+$/, '')}/api/asks:backfill`, { method: 'POST', headers: { authorization: `Bearer ${hub.token}`, 'content-type': 'application/json' }, body: '{}' })
    if (!res.ok) {
      io.err(`the docketship hub answered ${res.status} to POST /api/asks:backfill\n`)
      return 1
    }
    const result = (await res.json()) as { answered: number; remaining: number }
    io.out(`${result.answered} answered, ${result.remaining} remaining\n`)
    return 0
  } catch (error) {
    io.err(`the docketship hub is not reachable at ${hub.url}: ${errorMessage(error)}\n`)
    return 1
  }
}

export function briefAnswerMain(argv: string[]): Promise<number> {
  return runBriefAnswer(argv, { out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text) })
}
