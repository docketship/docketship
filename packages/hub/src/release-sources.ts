// docketship#3027 (reqts/picker-home-redesign.md, piece 6): the production `ReleaseSources` behind `HubOptions.release`.
// `facts` reads each watched repo's develop through the hub's `gh`: the merges the production branch lacks, the develop head, its check runs, and when the production branch last moved.
// `open` runs the repo's Pipecraft pipeline on develop, whose `promote` job opens `pipecraft-promote/develop-to-<branch>-<version>`. Nothing here merges a PR.
import type { ReleaseFacts } from '../../../src/core/release-ready.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import { errorMessage } from '../../../src/util/errors.ts'
import type { ReleaseSources } from './release.ts'

const PRODUCTION_BRANCH = 'main'
const PIPELINE_WORKFLOW = 'pipeline.yml'
const SMOKE_CHECK = /smoke/i
/** A check run that did not fail: green, a neutral result, or a skipped job. */
const PASSING = new Set(['success', 'neutral', 'skipped'])

export interface ReleaseSourceDeps {
  gh: Pick<GitHubPort, 'run'>
  /** The repos the hub watches: the registry's, never a repo the registry lacks. */
  repos(): readonly string[]
  /** Resolved `promotion_branch` policy for a repo: null skips release asks for that repo, a string names the production branch directly, and undefined falls back to `.pipecraftrc` / `main`. */
  promotionBranchOf?: (repo: string) => string | null | undefined
  /** A repo's open bugs, from the hub's mirror. */
  bugs(repo: string): Promise<ReleaseFacts['bugs']>
  now(): Date
  /** A repo is read again only after this many milliseconds; `facts` is asked on every asks and env request. */
  windowMs: number
  warn(message: string): void
}

interface CompareRead {
  aheadBy: number
  /** First line of each commit message ahead of the production branch, oldest first (GitHub's compare order). */
  titles: string[]
  lastMergeAt: string | null
}

interface CheckRun {
  name: string
  status: string
  conclusion: string | null
  startedAt: string | null
}

/** The `--jq` filter that cuts a compare answer down to what `facts` reads; a 250-commit compare with file lists is megabytes. */
const COMPARE_JQ = '{aheadBy: .ahead_by, titles: [.commits[].commit.message | split("\\n")[0]], lastMergeAt: (.commits[-1].commit.committer.date // null)}'
const CHECKS_JQ = '.check_runs[] | {name, status, conclusion, startedAt: .started_at}'
/** The repo's workflows that can run: a disabled one starts no run. */
const WORKFLOWS_JQ = '.workflows[] | select(.state == "active") | {name, path}'

/** `finalBranch` from the repo's `.pipecraftrc`, else `main`. A repo with no config file, or one that names no branch, releases to `main`. */
function productionBranchOf(config: string): string {
  const named = /^finalBranch:\s*["']?([^\s"'#]+)/m.exec(config)?.[1]
  return named ?? PRODUCTION_BRANCH
}

export function createReleaseSources(deps: ReleaseSourceDeps): ReleaseSources {
  const read = async (repo: string, args: string[]): Promise<string> => (await deps.gh.run(args, { repo })).stdout.trim()

  const productionBranch = async (repo: string): Promise<string> => {
    const configured = deps.promotionBranchOf?.(repo)
    if (typeof configured === 'string' && configured !== '') return configured
    try {
      return productionBranchOf(Buffer.from(await read(repo, ['api', `repos/${repo}/contents/.pipecraftrc`, '--jq', '.content']), 'base64').toString('utf8'))
    } catch {
      return PRODUCTION_BRANCH
    }
  }

  const compare = async (repo: string, branch: string): Promise<CompareRead> => {
    const parsed = JSON.parse(await read(repo, ['api', `repos/${repo}/compare/${branch}...develop`, '--jq', COMPARE_JQ])) as Partial<CompareRead>
    return { aheadBy: parsed.aheadBy ?? 0, titles: parsed.titles ?? [], lastMergeAt: parsed.lastMergeAt ?? null }
  }

  const checkRuns = async (repo: string, sha: string): Promise<CheckRun[]> =>
    (await read(repo, ['api', `repos/${repo}/commits/${sha}/check-runs`, '--paginate', '--jq', CHECKS_JQ]))
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as CheckRun)

  /** True when an active workflow of the repo is a smoke test (by name or file path). Null when the list cannot be read. */
  const definesSmoke = async (repo: string): Promise<boolean | null> => {
    try {
      const lines = (await read(repo, ['api', `repos/${repo}/actions/workflows`, '--paginate', '--jq', WORKFLOWS_JQ])).split('\n').filter((line) => line !== '')
      return lines.some((line) => {
        const workflow = JSON.parse(line) as { name?: string; path?: string }
        return SMOKE_CHECK.test(`${workflow.name ?? ''} ${workflow.path ?? ''}`)
      })
    } catch {
      return null
    }
  }

  const factsOf = async (repo: string): Promise<ReleaseFacts> => {
    const branch = await productionBranch(repo)
    const ahead = await compare(repo, branch)
    const base = { repo, mergesAhead: ahead.aheadBy, changelog: [...ahead.titles].reverse(), compareUrl: `https://github.com/${repo}/compare/${branch}...develop`, bugs: [] as ReleaseFacts['bugs'] }
    // Nothing ahead reads as nothing to release whatever the checks say, so the checks of an up-to-date repo are not read.
    if (ahead.aheadBy <= 0) return { ...base, ciGreen: false, smokePassedAfterLastMerge: false, lastReleaseAt: null, headSha: '' }
    const headSha = await read(repo, ['api', `repos/${repo}/branches/develop`, '--jq', '.commit.sha'])
    const [runs, lastReleaseAt, bugs] = await Promise.all([
      checkRuns(repo, headSha),
      read(repo, ['api', `repos/${repo}/commits/${branch}`, '--jq', '.commit.committer.date']).then((date) => (date === '' ? null : date)).catch(() => null),
      deps.bugs(repo),
    ])
    // A missing check is not a passing check: no run at all, or one still running, is not green.
    const passed = (run: CheckRun): boolean => run.status === 'completed' && run.conclusion !== null && PASSING.has(run.conclusion)
    const ciGreen = runs.length > 0 && runs.every(passed)
    const ciGap = runs.length === 0 ? 'none' : !ciGreen && runs.every((run) => run.status !== 'completed' || passed(run)) ? 'running' : undefined
    const lastMerge = ahead.lastMergeAt === null ? Number.NaN : Date.parse(ahead.lastMergeAt)
    const smokes = runs.filter((run) => SMOKE_CHECK.test(run.name))
    // A repo whose workflows hold no smoke test has nothing that can run one, so the check cannot be missing: two watched repos sat held on "staging smoke test has not passed" for that reason.
    // A smoke workflow with no run on the head, or a workflow list that could not be read, still counts as not passed.
    const smokePassedAfterLastMerge = smokes.length > 0
      ? smokes.every((run) => run.status === 'completed' && run.conclusion === 'success' && run.startedAt !== null && Date.parse(run.startedAt) >= lastMerge)
      : (await definesSmoke(repo)) === false
    return { ...base, ciGreen, ...(ciGap === undefined ? {} : { ciGap }), smokePassedAfterLastMerge, lastReleaseAt, headSha, bugs }
  }

  const held = new Map<string, { at: number; value: Promise<ReleaseFacts | null> }>()
  const one = (repo: string, at: number): Promise<ReleaseFacts | null> => {
    const key = repo.toLowerCase()
    const cached = held.get(key)
    if (cached !== undefined && at - cached.at < deps.windowMs) return cached.value
    const value = factsOf(repo).catch((error: unknown) => {
      deps.warn(`hub: the release read of ${repo} failed: ${errorMessage(error)}`)
      return null
    })
    held.set(key, { at, value })
    return value
  }

  return {
    async facts() {
      const at = deps.now().getTime()
      const eligible = deps.repos().filter((repo) => deps.promotionBranchOf?.(repo) !== null)
      return (await Promise.all(eligible.map((repo) => one(repo, at)))).flatMap((facts) => (facts === null ? [] : [facts]))
    },
    async open(repo) {
      await deps.gh.run(['workflow', 'run', PIPELINE_WORKFLOW, '--repo', repo, '--ref', 'develop'], { repo })
    },
  }
}
