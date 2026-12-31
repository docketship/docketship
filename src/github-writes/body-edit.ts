// #427: an edit to an issue or PR body that keeps every edit another writer made after this one read the body.
// GitHub's `PATCH /issues/{n}` takes no precondition, so the check is ours: read the body, compute the new text from that read, read again right
// before the write, and write only when `updated_at` still equals the first read's value. A mismatch re-applies the change to the fresh body.
// Between the second read and the PATCH a few milliseconds remain open; the second read shrinks the window from the length of a thread's whole
// turn (the 2026-12-31 incident: 12 minutes) to one HTTP round trip.
import { z } from 'zod'
import type { GitHubPort } from '../ports/index.js'

/** How many times an edit reads, applies and checks before it gives up. */
const BODY_EDIT_TRIES = 3

/** One named change to a body: append a block, or replace one exact string. */
export type BodyChange = { kind: 'append'; block: string } | { kind: 'replace'; from: string; to: string }

/** An edit that cannot finish: the replaced string is missing or ambiguous, or the body changed on every try. Nothing was written. */
export class BodyEditError extends Error {}

const SnapshotSchema = z.object({ body: z.string().nullable(), updated_at: z.string(), html_url: z.string() })

interface Snapshot {
  body: string
  updatedAt: string
  url: string
}

async function readSnapshot(gh: Pick<GitHubPort, 'run'>, repo: string, number: number): Promise<Snapshot> {
  const { stdout } = await gh.run(['api', `repos/${repo}/issues/${number}`])
  const parsed = SnapshotSchema.parse(JSON.parse(stdout))
  return { body: parsed.body ?? '', updatedAt: parsed.updated_at, url: parsed.html_url }
}

/** `body` with `change` applied. A replace names a string that appears exactly once; any other count throws. */
function applyBodyChange(body: string, change: BodyChange, ref: string): string {
  if (change.kind === 'append') {
    const block = change.block.trimEnd()
    const head = body.trimEnd()
    return head === '' ? `${block}\n` : `${head}\n\n${block}\n`
  }
  const count = change.from === '' ? 0 : body.split(change.from).length - 1
  if (count !== 1) throw new BodyEditError(`${ref} holds ${count} copies of the string to replace; a replace needs exactly 1, so nothing was written`)
  return body.replace(change.from, () => change.to)
}

/** Edits the body of issue or PR `repo#number` by `change`. Returns the URL it edited and the try that wrote. */
export async function editBody(gh: Pick<GitHubPort, 'run'>, input: { repo: string; number: number; change: BodyChange; tries?: number }): Promise<{ url: string; tries: number }> {
  const { repo, number, change } = input
  const ref = `${repo}#${number}`
  const tries = input.tries ?? BODY_EDIT_TRIES
  for (let attempt = 1; attempt <= tries; attempt++) {
    const read = await readSnapshot(gh, repo, number)
    const next = applyBodyChange(read.body, change, ref)
    const recheck = await readSnapshot(gh, repo, number)
    if (recheck.updatedAt !== read.updatedAt) continue
    await gh.run(['api', `repos/${repo}/issues/${number}`, '-X', 'PATCH', '-f', `body=${next}`])
    return { url: recheck.url, tries: attempt }
  }
  throw new BodyEditError(`${ref} changed during each of ${tries} tries; nothing was written`)
}
