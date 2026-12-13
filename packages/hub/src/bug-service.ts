// docketship#2980 (reqts/picker-home-redesign.md, piece 5): the hub's `bugs` service, the read and the write behind the home's bug section.
// `GET /api/bugs?repo=<repo>` answers `bugList` (src/core/bug-budget.ts) for a repo: the mirror's issues, the ledger's Fix launches, each launch thread's `settledAt`, and the merged PRs that `failedFixes` reads.
// `POST /api/bugs:retier` adds the new `tier:*` label to a bug and removes the others (`retierLabels`) through `gh issue edit`, then reads the issue back into the mirror.
// The merged PRs come from one source, `ghMergedPrs`: the repo's `gh pr list --state merged` closing references. It is read only when an open bug has a Fix launch whose thread settled, because no other bug can count a failed fix.
import { BadRequest, NotFound, Unavailable, Unprocessable } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import type { z } from 'zod'
import { bugList, isBug, retierLabels, type BugList, type FixLaunch, type MergedPr } from '../../../src/core/bug-budget.ts'
import { storyKeyOf, type IssueFacts, type LedgerSnapshot } from '../../../src/core/model.ts'
import { ensureLabels } from '../../../src/github-writes/ensure-labels.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import { errorMessage } from '../../../src/util/errors.ts'
import type { ReadTarget } from './github.ts'
import { serviceSchemas } from './schemas.ts'

type RetierResult = z.infer<typeof serviceSchemas.bugs.retier.result>

export interface BugDeps {
  /** The repo's issues as the derive reads them (the mirror), at `at`. */
  issues(at: Date): Promise<readonly IssueFacts[]>
  /** The launch ledger; its Fix launches name the bugs a Fix thread worked. */
  ledger(): Pick<LedgerSnapshot, 'launches' | 'foreign'>
  /** The agents' threads; a launch counts only when its thread is listed and settled. */
  threads(): Promise<ReadonlyArray<{ threadId: string; settledAt: string | null }>>
  /** The merged PRs of a repo with the issues each closes. Read only when an open bug has a settled Fix launch. */
  mergedPrs(repo: string): Promise<readonly MergedPr[]>
  /** The repos the hub serves, in the allowlist's spelling. */
  repos(): string[]
  /** The machine's `gh` login, which a re-tier runs on. Absent: the verb answers 503. */
  gh?: Pick<GitHubPort, 'run'> | undefined
  /** The mirror read after a write (`HubGithub.readBack`). */
  readBack?: ((repo: string, targets: readonly ReadTarget[]) => Promise<{ failed: string[] }>) | undefined
  now(): Date
}

interface ClosingReference {
  number: number
  repository: { name: string; owner: { login: string } }
}

/** `gh pr list --state merged` over a repo's last 100 merged PRs, each with the issues its closing keywords name (as story keys, which is how issue facts are keyed). */
export const ghMergedPrs = (gh: Pick<GitHubPort, 'run'>): ((repo: string) => Promise<MergedPr[]>) => async (repo) => {
  const out = await gh.run(['pr', 'list', '--repo', repo, '--state', 'merged', '--limit', '100', '--json', 'mergedAt,closingIssuesReferences'], { repo })
  const prs = JSON.parse(out.stdout) as Array<{ mergedAt: string; closingIssuesReferences: ClosingReference[] }>
  return prs.map((pr) => ({ closes: pr.closingIssuesReferences.map((ref) => storyKeyOf(`${ref.repository.owner.login}/${ref.repository.name}`, ref.number)), mergedAt: pr.mergedAt }))
}

export class BugService {
  constructor(private readonly deps: BugDeps) {}

  private served(name: string): string {
    const repo = this.deps.repos().find((known) => known.toLowerCase() === name.toLowerCase())
    if (repo === undefined) throw new NotFound(`the hub serves no repo ${name}`)
    return repo
  }

  private async issuesOf(repo: string, at: Date): Promise<IssueFacts[]> {
    return (await this.deps.issues(at)).filter((issue) => issue.repo.toLowerCase() === repo.toLowerCase())
  }

  /** `GET /api/bugs?repo=<repo>`. */
  async find(params: Params): Promise<BugList> {
    const parsed = serviceSchemas.bugs.find.query.safeParse(params.query ?? {})
    if (!parsed.success) throw new BadRequest('query needs a repo', { issues: parsed.error.issues })
    const repo = this.served(parsed.data.repo)
    const now = this.deps.now()
    const issues = await this.issuesOf(repo, now)
    const ledger = this.deps.ledger()
    const keys = new Set(issues.filter((issue) => issue.state === 'open' && isBug(issue.labels)).map((issue) => issue.key.toLowerCase()))
    const launches: FixLaunch[] = [...ledger.launches, ...(ledger.foreign ?? [])].filter((launch) => launch.kind === 'fix' && keys.has(launch.subjectKey.toLowerCase()))
    const threads = launches.length === 0 ? [] : await this.deps.threads()
    const settled = new Set(threads.filter((thread) => thread.settledAt !== null).map((thread) => thread.threadId))
    const mergedPrs = launches.some((launch) => settled.has(launch.threadId)) ? await this.deps.mergedPrs(repo) : []
    return bugList({ issues, launches, threads, mergedPrs, now: now.getTime() })
  }

  /** `POST /api/bugs:retier`. */
  async retier(data: unknown): Promise<RetierResult> {
    const parsed = serviceSchemas.bugs.retier.data.safeParse(data)
    if (!parsed.success) throw new BadRequest('body needs story (owner/repo#N) and a tier', { issues: parsed.error.issues })
    const [name = '', number = ''] = parsed.data.story.split('#')
    const repo = this.served(name)
    const issue = (await this.issuesOf(repo, this.deps.now())).find((candidate) => candidate.number === Number(number))
    if (issue === undefined) throw new NotFound(`the mirror holds no issue ${parsed.data.story}`)
    if (!isBug(issue.labels)) throw new Unprocessable(`${parsed.data.story} is not labelled bug, so it has no tier to set`)
    const { add, remove } = retierLabels(issue.labels, parsed.data.tier)
    const result: RetierResult = { story: parsed.data.story, tier: parsed.data.tier, added: add, removed: remove, mirrorRead: 'ok' }
    if (add.length === 0 && remove.length === 0) return result
    if (this.deps.gh === undefined) throw new Unavailable('This hub has no GitHub write path configured')
    try {
      await ensureLabels(this.deps.gh, repo, add)
      await this.deps.gh.run(['issue', 'edit', String(issue.number), '--repo', repo, ...add.flatMap((label) => ['--add-label', label]), ...remove.flatMap((label) => ['--remove-label', label])])
    } catch (error) {
      throw new Unavailable(`GitHub did not take the re-tier of ${parsed.data.story}: ${errorMessage(error)}`)
    }
    const read = await this.deps.readBack?.(repo, [{ kind: 'issue', number: issue.number }]).catch(() => ({ failed: ['read-back threw'] }))
    return { ...result, mirrorRead: read !== undefined && read.failed.length === 0 ? 'ok' : 'failed' }
  }
}
