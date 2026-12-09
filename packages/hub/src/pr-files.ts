// docketship#4216: the changed files of a pull request, read one page of GitHub's `pulls/{n}/files` at a time.
// The first page alone holds 100 files; a PR with more would lose the rest, so the read walks the pages until one comes back short.
import { z } from 'zod'
import type { GitHubPort } from '../../../src/ports/types.js'

const PrFileSchema = z.object({ filename: z.string(), patch: z.string().optional() })
const PageSchema = z.array(PrFileSchema)

export interface PrFile {
  filename: string
  /** GitHub leaves the patch out of a binary or very large file. */
  patch?: string | undefined
}

/** GitHub's page size cap for this endpoint. */
const PAGE_SIZE = 100
/** GitHub lists at most 3000 files of a PR, which is 30 pages. */
const MAX_PAGES = 30

/**
 * Every changed file of the PR in GitHub's order. With `stopAt`, the read ends on the page that holds that file name, so a comment on an early file costs one request.
 * A failed request throws; the caller decides what a missing list means.
 */
export async function readPrFiles(gh: Pick<GitHubPort, 'run'>, repo: string, number: number, stopAt?: string): Promise<PrFile[]> {
  const files: PrFile[] = []
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const out = await gh.run(['api', `repos/${repo}/pulls/${number}/files?per_page=${PAGE_SIZE}&page=${page}`], { repo })
    const batch = PageSchema.parse(JSON.parse(out.stdout))
    files.push(...batch)
    if (batch.length < PAGE_SIZE) break
    if (stopAt !== undefined && batch.some((file) => file.filename === stopAt)) break
  }
  return files
}
