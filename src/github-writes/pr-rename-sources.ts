// docketship#4878: the old path of each file a PR renames. GitHub's GraphQL `PullRequestChangedFile` has no old-path field, so the old paths come from REST `pulls/{n}/files`.
import type { GitHubPort } from '../ports/index.js'

/**
 * The `previous_filename` of every renamed file of PR `number`, through the REST files list (`--paginate` reads each page). A failed read returns `null`.
 * A copy keeps its source in place, so only `status: renamed` counts.
 */
async function renameSourcePaths(repo: string, number: number, gh: Pick<GitHubPort, 'run'>): Promise<string[] | null> {
  try {
    const out = (await gh.run(['api', '--paginate', `repos/${repo}/pulls/${number}/files`, '--jq', '.[] | select(.status == "renamed") | .previous_filename'], { repo })).stdout
    return out.split('\n').filter((line) => line !== '')
  } catch {
    return null
  }
}

/**
 * `paths` plus the old path of each rename. `expected` is how many renames the caller counted in the file list (`null`: unknown, so the REST list is read anyway).
 * A failed read, or a list with fewer old paths than `expected`, returns `complete: false`: the PR may touch a path the list lacks, and the hold on it reads the list as truncated.
 */
export async function withRenameSources(repo: string, number: number, paths: readonly string[], expected: number | null, gh: Pick<GitHubPort, 'run'>): Promise<{ paths: string[]; complete: boolean }> {
  if (expected === 0) return { paths: [...paths], complete: true }
  const read = await renameSourcePaths(repo, number, gh)
  const merged = [...new Set([...paths, ...(read ?? [])])]
  return { paths: merged, complete: read !== null && (expected === null || read.length >= expected) }
}
