// docketship#953, #4012 (reqts/swarm.md). `docketship swarm <feature>/<name> --n <count> --env <machine id> [--sha <40 hex>] [--parallel <k>]` runs one journey N times on a joined machine and prints the pass rate, p50 and p95.
// Each run is one `POST /api/machines/{id}:journey` on the hub, which sends the machine's agent a `journey-run` command over the agent link; the laptop only sends requests, so the builds and sandboxes load the remote machine.
import { join } from 'node:path'
import { DEFAULT_CONFIG_DIR } from '../../config/config.js'
import { hubTargetOf, type HubTargetSource } from '../../config/env-file.js'
import { nodeGitRunner } from '../../producer/common/git.js'
import { ports } from '../../ports/index.js'
import { errorMessage } from '../../util/errors.js'
import { formatSwarm, runSwarm, summarizeSwarm, type RemoteRun } from '../../verify/swarm.js'
import { z } from 'zod'

const USAGE = 'usage: docketship swarm <feature>/<name> --n <count> --env <machine id> [--sha <40 hex>] [--parallel <k>]\n'
const REF_RE = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/
const SHA_RE = /^[0-9a-f]{40}$/
const MAX_RUNS = 200
const DEFAULT_PARALLEL = 4
/** A request waits its turn on the agent and then builds a checkout, so the default allows a long queue. The hub waits as long. */
const DEFAULT_TIMEOUT_MS = 30 * 60_000

export interface SwarmIo {
  out(text: string): void
  err(text: string): void
  /** The hub the runs go through; null when neither `DOCKETSHIP_HUB_URL` nor its token is set. */
  hub(): { url: string; token: string } | null
  /** The sha to run when `--sha` is absent. */
  headSha(): Promise<string> | string
  fetch: typeof fetch
  /** How long one request may take, queue time included. */
  timeoutMs: number
}

const RemoteRunSchema = z.object({ ref: z.string(), sha: z.string().regex(SHA_RE), ok: z.boolean(), detail: z.string(), ms: z.number(), buildMs: z.number() })

/** A 404 from the hub with a `message`: the feature map at the sha has no such journey. That is the request's fault, not a dropped run. */
class UnknownJourneyError extends Error {}

async function requestRun(io: SwarmIo, hub: { url: string; token: string }, machine: string, ref: string, sha: string): Promise<RemoteRun> {
  let res: Response
  try {
    res = await io.fetch(`${hub.url.replace(/\/+$/, '')}/api/machines/${encodeURIComponent(machine)}:journey`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${hub.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ref, sha }),
      signal: AbortSignal.timeout(io.timeoutMs),
    })
  } catch (error) {
    const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : ''
    throw new Error(`${errorMessage(error)}${cause}`)
  }
  const text = await res.text()
  if (res.status === 404 && messageOf(text) !== null) throw new UnknownJourneyError(messageOf(text) ?? '')
  if (!res.ok) throw new Error(`the hub answered ${res.status}${messageOf(text) === null ? '' : `: ${messageOf(text)}`}`)
  const parsed = RemoteRunSchema.safeParse(safeJson(text))
  if (!parsed.success) throw new Error('the hub answered a body that is not a journey run')
  return parsed.data
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function messageOf(text: string): string | null {
  const body = safeJson(text)
  return typeof body === 'object' && body !== null && 'message' in body && typeof body.message === 'string' ? body.message : null
}

function flag(argv: string[], name: string): string | undefined {
  const at = argv.indexOf(name)
  return at === -1 ? undefined : argv[at + 1]
}

/** Exit 0 when every run passed, 1 when any run failed or dropped out, 2 on bad arguments. */
export async function executeSwarm(argv: string[], io: SwarmIo): Promise<number> {
  const ref = argv.find((a, i) => !a.startsWith('--') && !(argv[i - 1]?.startsWith('--') ?? false))
  const n = Number(flag(argv, '--n'))
  const parallel = Number(flag(argv, '--parallel') ?? DEFAULT_PARALLEL)
  const envId = flag(argv, '--env')
  const bad = (reason: string): number => {
    io.err(`${reason}\n${USAGE}`)
    return 2
  }
  if (ref === undefined || !REF_RE.test(ref)) return bad(`"${ref ?? ''}" is not a <feature>/<name> journey`)
  if (!Number.isInteger(n) || n < 1 || n > MAX_RUNS) return bad(`--n must be a whole number from 1 to ${MAX_RUNS}`)
  if (!Number.isInteger(parallel) || parallel < 1) return bad('--parallel must be a whole number of 1 or more')
  if (envId === undefined) return bad('--env names no machine')
  const sha = flag(argv, '--sha') ?? (await io.headSha())
  if (!SHA_RE.test(sha)) return bad(`"${sha}" is not a 40-hex commit sha`)
  const hub = io.hub()
  if (hub === null) return bad('no hub is configured: set DOCKETSHIP_HUB_URL and DOCKETSHIP_HUB_TOKEN')

  let unknown: string | null = null
  const runs = await runSwarm({
    n,
    parallel,
    sha,
    call: async (index) => {
      try {
        return await requestRun(io, hub, envId, ref, sha)
      } catch (error) {
        if (error instanceof UnknownJourneyError) unknown = error.message
        throw error
      }
    },
  })
  if (unknown !== null) return bad(`${envId}: ${unknown}`)
  io.out(formatSwarm(ref, envId, runs))
  const summary = summarizeSwarm(runs)
  return summary.pass === summary.n ? 0 : 1
}

/** The `swarm` subcommand, against the hub `DOCKETSHIP_HUB_URL` names, this directory's git checkout and the real network. */
export async function swarmMain(argv: string[], source: HubTargetSource = {}): Promise<number> {
  return executeSwarm(argv, {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
    hub: () => hubTargetOf({ ...source, envFile: source.envFile ?? join(DEFAULT_CONFIG_DIR, 'env'), err: (text) => process.stderr.write(text) }, () => ports().env.all()),
    headSha: async () => (await nodeGitRunner().run(['rev-parse', 'HEAD'], process.cwd())).stdout.trim(),
    fetch: (...args) => ports().env.fetch(...args),
    timeoutMs: DEFAULT_TIMEOUT_MS,
  })
}
