// docketship#4794: a repo's feature map (the `<feature>.md` files of its map directory), read through the GitHub contents API so no clone is needed.
// A `journey:` Done-when item that names a feature outside the map gets an `unknown-journey` finding; a repo whose map the hub does not hold is not checked.
import { z } from 'zod'
import type { GitHubPort } from '../../../../src/ports/types.ts'
import { bodyOf } from '../../../../src/policy/repo-file.ts'
import { parseHttpHead } from '../../../../src/producer/picker/async-lookups.ts'
import { featureMapPathOf } from '../../../../src/verify/feature-entry.ts'
import { featureNamesOf } from '../../../../src/verify/journeys.ts'

/** What the hub keeps between reads, as stored. `names: null` is a repo with no map directory. `path`: the directory the record was read from; absent on a record stored before `journeys.features_dir` existed. */
export const FeatureMapRecordSchema = z.object({ names: z.array(z.string()).nullable(), etag: z.string().nullable(), checkedAt: z.number(), path: z.string().optional() })
export type FeatureMapRecord = z.infer<typeof FeatureMapRecordSchema>

const ListingSchema = z.array(z.object({ name: z.string(), type: z.string() }))

/** A 404 carries no ETag, so a repo with no map is probed again only after this long. */
const ABSENT_RECHECK_MS = 10 * 60 * 1000

/**
 * The repo's feature map on its default branch. No directory (404) is held for `ABSENT_RECHECK_MS` with no call; a listed directory is revalidated on
 * every read with `If-None-Match`, and a 304 costs no rate limit. Rejects on any other failure (the caller keeps `held`).
 * reqts/approvals-policy.md: `journeys` is the repo's resolved `policy.journeys`; its `featuresDir` names the directory. A `held` record read from another directory is dropped, so its ETag and its absent-map rest do not apply to the new one.
 */
export async function readFeatureMap(repo: string, held: FeatureMapRecord | null, gh: Pick<GitHubPort, 'run'>, now: number, journeys?: { featuresDir?: string }): Promise<FeatureMapRecord> {
  const path = featureMapPathOf(repo, journeys)
  if (held !== null && held.path !== undefined && held.path !== path) held = null
  if (held !== null && held.names === null && now - held.checkedAt < ABSENT_RECHECK_MS) return held
  const etag = held?.etag ?? null
  const args = ['api', '-i', ...(etag === null ? [] : ['-H', `If-None-Match: ${etag}`]), `repos/${repo}/contents/${path}`]
  let raw: string
  try {
    raw = (await gh.run(args, { repo })).stdout
  } catch (err) {
    // `gh` exits 1 on a 304 or a 404 and prints the response on stdout.
    const stdout: unknown = typeof err === 'object' && err !== null && 'stdout' in err ? err.stdout : undefined
    const status = parseHttpHead(stdout).status
    if (status === 404) return { names: null, etag: null, checkedAt: now, path }
    if (status === 304 && held !== null) return { ...held, checkedAt: now, path }
    throw err
  }
  const head = parseHttpHead(raw)
  if (head.status !== 200) throw new Error(`gh api ${repo} ${path}: unexpected status ${head.status ?? 'none'}`)
  const files = ListingSchema.parse(JSON.parse(bodyOf(raw))).filter((entry) => entry.type === 'file')
  return { names: featureNamesOf(files.map((entry) => entry.name)), etag: head.etag, checkedAt: now, path }
}
