// #427: an edit to an issue or PR body that keeps every edit another writer made after this one read the body.
// GitHub's `PATCH /issues/{n}` takes no precondition, so the check is ours: read the body, compute the new text from that read, read again right
// before the write, and write only when `updated_at` still equals the first read's value. A mismatch re-applies the change to the fresh body.
// Between the second read and the PATCH a few milliseconds remain open; the second read shrinks the window from the length of a thread's whole
// turn (the 2026-12-31 incident: 12 minutes) to one HTTP round trip.
import { z } from 'zod'
import type { GhRunOptions, GitHubPort } from '../ports/index.js'

/** How many times an edit reads, applies and checks before it gives up. */
const BODY_EDIT_TRIES = 3

/** What a `rewrite` sees besides the body: the issue's state on the read the change is computed from (null when GitHub's answer carries none). */
interface BodyReadInfo {
  state: string | null
}

/**
 * One named change to a body: append a block, replace one exact string, or (#432) rewrite the body with a function of the body just read.
 * A rewrite answers the new text, or null for "nothing to write"; it runs again on the fresh body when the first try lost a race.
 */
export type BodyChange =
  | { kind: 'append'; block: string }
  | { kind: 'replace'; from: string; to: string }
  | { kind: 'rewrite'; apply: (body: string, info: BodyReadInfo) => string | null }

/** An edit that cannot finish: the replaced string is missing or ambiguous, or the body changed on every try. Nothing was written. */
export class BodyEditError extends Error {}

const SnapshotSchema = z.object({ body: z.string().nullable(), updated_at: z.string(), html_url: z.string().optional(), state: z.string().optional() })

interface Snapshot {
  body: string
  updatedAt: string
  url: string
  state: string | null
}

async function readSnapshot(gh: Pick<GitHubPort, 'run'>, repo: string, number: number, opts: GhRunOptions | undefined): Promise<Snapshot> {
  const { stdout } = await gh.run(['api', `repos/${repo}/issues/${number}`], opts)
  const parsed = SnapshotSchema.parse(JSON.parse(stdout))
  return { body: parsed.body ?? '', updatedAt: parsed.updated_at, url: parsed.html_url ?? '', state: parsed.state ?? null }
}

/** `body` with `change` applied. A replace names a string that appears exactly once; any other count throws. */
function applyBodyChange(read: Snapshot, change: BodyChange, ref: string): string | null {
  const body = read.body
  if (change.kind === 'rewrite') return change.apply(body, { state: read.state })
  if (change.kind === 'append') {
    const block = change.block.trimEnd()
    const head = body.trimEnd()
    return head === '' ? `${block}\n` : `${head}\n\n${block}\n`
  }
  const count = change.from === '' ? 0 : body.split(change.from).length - 1
  if (count !== 1) throw new BodyEditError(`${ref} holds ${count} copies of the string to replace; a replace needs exactly 1, so nothing was written`)
  return body.replace(change.from, () => change.to)
}

/**
 * Edits the body of issue or PR `repo#number` by `change`. Returns the URL it edited, the try that finished, and whether it wrote (a rewrite that answers null writes nothing).
 * `opts` rides on every `gh` call, so a hub writer keeps the `repo` its App token is chosen by.
 */
export async function editBody(gh: Pick<GitHubPort, 'run'>, input: { repo: string; number: number; change: BodyChange; tries?: number; opts?: GhRunOptions }): Promise<{ url: string; tries: number; wrote: boolean }> {
  const { repo, number, change, opts } = input
  const ref = `${repo}#${number}`
  const tries = input.tries ?? BODY_EDIT_TRIES
  for (let attempt = 1; attempt <= tries; attempt++) {
    const read = await readSnapshot(gh, repo, number, opts)
    const next = applyBodyChange(read, change, ref)
    if (next === null) return { url: read.url, tries: attempt, wrote: false }
    const recheck = await readSnapshot(gh, repo, number, opts)
    if (recheck.updatedAt !== read.updatedAt) continue
    await gh.run(['api', `repos/${repo}/issues/${number}`, '-X', 'PATCH', '-f', `body=${next}`], opts)
    return { url: recheck.url, tries: attempt, wrote: true }
  }
  throw new BodyEditError(`${ref} changed during each of ${tries} tries; nothing was written`)
}
