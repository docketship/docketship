// #313 S4, #2233. Wired as `docketship bind <threadId> <subject>`: binds a thread docketship did not launch to a subject through the
// hub's POST /api/rows/bindings (reqts/row-lifecycle.md §3.4, reqts/hub-row-actions.md). Conductor's `/next` calls it after it starts a story.
import { dirname, join } from 'node:path'
import { hubTargetOf, type HubTargetSource } from '../../config/env-file.js'
import { ports } from '../../ports/index.js'

import { errorMessage } from '../../util/errors.js'
import { parseCommandArgs } from '../args.js'
export interface BindIo extends HubTargetSource {
  out(text: string): void
  err(text: string): void
  /** Default: the global `fetch`. */
  fetch?: typeof fetch
}

const USAGE = 'usage: docketship bind <threadId> <subject> [--config <path>]\n'

/** Exit 0 when bound, 1 on a refusal or an unreachable bridge, 2 on usage. */
export async function runBind(argv: string[], io: BindIo): Promise<number> {
  const parsed = parseCommandArgs(argv, { options: {}, allowPositionals: true }, io, USAGE)
  if (parsed === undefined) return 1
  const { configPath, positionals } = parsed
  const [threadId, subject, ...extra] = positionals
  if (threadId === undefined || subject === undefined || extra.length > 0) {
    io.err(USAGE)
    return 2
  }
  // `--config <path>` names the bridge's config; its env file sits beside it, where the bridge's launchd job reads the hub settings.
  const hub = hubTargetOf(configPath === undefined ? io : { ...io, envFile: io.envFile ?? join(dirname(configPath), 'env') }, () => ports().env.all())
  if (hub === null) {
    io.err('no hub to bind through: set DOCKETSHIP_HUB_URL and DOCKETSHIP_API_TOKEN in the environment or the env file beside the bridge config\n')
    return 1
  }
  const base = hub.url.replace(/\/+$/, '')
  let res: Response
  try {
    res = await (io.fetch ?? ports().env.fetch)(`${base}/api/rows/bindings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${hub.token}` },
      body: JSON.stringify({ threadId, subject }),
    })
  } catch (error) {
    io.err(`the docketship hub is not reachable at ${base}: ${errorMessage(error)}\n`)
    return 1
  }
  if (res.ok) {
    const answer = (await res.json().catch(() => null)) as { bound?: boolean } | null
    io.out(answer?.bound === false ? `${threadId} was already bound to ${subject}\n` : `bound ${threadId} to ${subject}\n`)
    return 0
  }
  const body = (await res.json().catch(() => null)) as { message?: string; reason?: string; error?: string } | null
  io.err(`${body?.message ?? body?.reason ?? body?.error ?? `the hub answered ${res.status}`}\n`)
  return 1
}

export function bindMain(argv: string[]): Promise<number> {
  return runBind(argv, { out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text) })
}
