// docketship#4643, #4780: whether a merge is not deployed yet. A `post-deploy` item that is red before the deploy is the deploy, not a failure.
// docketship's own merge is judged by the build the hub runs, which the updater deploys minutes after the merge (a quiet period, the `gate` check, a build). A merge in another repo is judged by that repo's GitHub deployments.
import { z } from 'zod'
import type { GitHubPort } from '../../../src/ports/types.ts'

/** The short or full sha `gitBuildId` stamps into a build; `dev` and a release tag name no commit. */
const COMMIT_ID = /^[0-9a-f]{7,40}$/i

const DeploymentsSchema = z.array(z.object({ id: z.number(), sha: z.string(), created_at: z.string() }))
const StatusesSchema = z.array(z.object({ state: z.string() }))

type Gh = (path: string, ...rest: string[]) => Promise<string>

/**
 * docketship#4780: whether `repo` records deployments and none with a `success` status, in any environment, contains `sha`. A deployment keeps its `success` status after a later one makes it
 * `inactive`. Only one created since the commit can contain it; the newest 100 are read. A repo with no deployment answers false: nothing would ever end a wait there.
 */
async function deploymentsLack(gh: Gh, repo: string, sha: string): Promise<boolean> {
  const deployments = DeploymentsSchema.parse(JSON.parse(await gh(`repos/${repo}/deployments?per_page=100`)))
  if (deployments.length === 0) return false
  const committedAt = Date.parse(await gh(`repos/${repo}/commits/${sha}`, '--jq', '.commit.committer.date'))
  const contains = new Map<string, boolean>([[sha, true]])
  for (const deployment of deployments) {
    if (Date.parse(deployment.created_at) < committedAt) continue
    let holds = contains.get(deployment.sha)
    if (holds === undefined) {
      const status = await gh(`repos/${repo}/compare/${sha}...${deployment.sha}`, '--jq', '.status')
      holds = status === 'ahead' || status === 'identical'
      contains.set(deployment.sha, holds)
    }
    if (!holds) continue
    const statuses = StatusesSchema.parse(JSON.parse(await gh(`repos/${repo}/deployments/${deployment.id}/statuses?per_page=100`)))
    if (statuses.some((s) => s.state === 'success')) return false
  }
  return true
}

/**
 * Builds the hub's `buildLacks` probe. For docketship's own repo, GitHub's compare endpoint answers `status` for the build commit against the merge sha: `ahead` (the merge is newer than the build) and
 * `diverged` (the merge is not in the build's history) mean the build lacks it; `identical` and `behind` mean the build holds it. A build id that names no commit and an unknown status answer false.
 * For another repo, whose commits the hub build does not hold, see `deploymentsLack`. A failed read answers false, so the run is judged as before.
 */
export function buildLacksWith(gh: Pick<GitHubPort, 'run'>, buildId: string | undefined, ownRepo: () => string): (repo: string, sha: string) => Promise<boolean> {
  return async (repo, sha) => {
    const read: Gh = async (path, ...rest) => (await gh.run(['api', path, ...rest], { repo })).stdout.trim()
    try {
      if (repo.toLowerCase() !== ownRepo().toLowerCase()) return await deploymentsLack(read, repo, sha)
      if (buildId === undefined || !COMMIT_ID.test(buildId)) return false
      const status = await read(`repos/${repo}/compare/${buildId}...${sha}`, '--jq', '.status')
      return status === 'ahead' || status === 'diverged'
    } catch {
      return false
    }
  }
}
