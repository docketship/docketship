// docketship#4631. Wired as `docketship blocked-claims-audit [--t3-db <path>]`.
// Lists every story whose newest claimant thread ended on a blocked story (`endedBlockedByText`), open or closed, then prints
// "N listed, M lose autoClose, K closed with no merged PR". It reopens and closes nothing; the list goes to the owner.
// Thread facts come from T3's database (read-only), story state and closing PRs from `gh api` (REST) through the ports.
import { auditBlockedClaims, repoOfStory, type AuditStoryState, type AuditThread } from '../../core/blocked-claims-audit.js'
import type { SubjectKey } from '../../core/model.js'
import { storyNumberOfBranch } from '../../core/story-branch.js'
import { ports } from '../../ports/index.js'
import { defaultT3DbPath, queryAssistantMessages, queryDkThreadSummaries, withT3Db } from '../../t3/db.js'
import { errorMessage } from '../../util/errors.js'

const USAGE = 'usage: docketship blocked-claims-audit [--t3-db <path>]'
const GH_MAX_BUFFER = 64 * 1024 * 1024
const ID_CHUNK = 500

export interface BlockedClaimsAuditIo {
  out(text: string): void
  err(text: string): void
  /** The `dk.` threads in T3's database at `dbPath`. Default: the database, read-only. */
  threads?(dbPath: string): AuditThread[]
  /** Open and closed stories of `repo`, with whether a merged PR closes each. Default: two REST lists. */
  stories?(repo: string): Promise<Map<number, AuditStoryState>>
}

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)

/** A JSON-text column that holds a non-empty array or a non-null object reads as a linked PR. */
function linksPr(...columns: unknown[]): boolean {
  return columns.some((column) => {
    if (typeof column !== 'string') return false
    try {
      const value: unknown = JSON.parse(column)
      return Array.isArray(value) ? value.length > 0 : value !== null && typeof value === 'object'
    } catch {
      return false
    }
  })
}

function defaultThreads(dbPath: string): AuditThread[] {
  return withT3Db(dbPath, (db) => {
    const rows = queryDkThreadSummaries(db)
    const ids = rows.flatMap((r) => (typeof r.thread_id === 'string' ? [r.thread_id] : []))
    const newestText = new Map<string, string>()
    for (let i = 0; i < ids.length; i += ID_CHUNK) {
      // Oldest first, so the last row per thread is its newest message.
      for (const m of queryAssistantMessages(db, ids.slice(i, i + ID_CHUNK))) {
        const threadId = text(m.thread_id)
        if (threadId !== null) newestText.set(threadId, text(m.text) ?? '')
      }
    }
    return rows.flatMap((r) => {
      const threadId = text(r.thread_id)
      const createdAt = text(r.created_at)
      if (threadId === null || createdAt === null) return []
      return [{ threadId, createdAt, settledAt: text(r.settled_at), branch: text(r.branch), hasPullRequest: linksPr(r.pull_requests, r.branch_pull_request), text: newestText.get(threadId) ?? '' }]
    })
  })
}

/** `gh api --paginate` with a `--jq` that prints one JSON object per line; REST, because the bridges hold the GraphQL budget. */
async function ghLines(path: string, jq: string): Promise<unknown[]> {
  const { stdout } = await ports().github.run(['api', '--paginate', path, '--jq', jq], { maxBuffer: GH_MAX_BUFFER })
  return stdout.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as unknown)
}

const CLOSING_KEYWORD = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+(?:[\w.-]+\/[\w.-]+)?#(\d+)/gi

async function defaultStories(repo: string): Promise<Map<number, AuditStoryState>> {
  const issues = (await ghLines(`repos/${repo}/issues?state=all&per_page=100`, '.[] | select(.pull_request == null) | {n: .number, s: .state}')) as Array<{ n: number; s: string }>
  const merged = (await ghLines(`repos/${repo}/pulls?state=closed&per_page=100`, '.[] | select(.merged_at != null) | {ref: .head.ref, body: (.body // "")}')) as Array<{ ref: string; body: string }>
  // A merged PR closes a story when its body names it after a closing keyword or its head branch is the story's own (`storyNumberOfBranch`).
  const closedByMerge = new Set<number>()
  for (const pr of merged) {
    const branch = storyNumberOfBranch(pr.ref)
    if (branch !== null) closedByMerge.add(branch)
    for (const m of pr.body.matchAll(CLOSING_KEYWORD)) closedByMerge.add(Number(m[1]))
  }
  return new Map(issues.map((i) => [i.n, { state: i.s === 'open' ? 'open' : 'closed', mergedPr: closedByMerge.has(i.n) }]))
}

export async function blockedClaimsAuditMain(args: string[], io: BlockedClaimsAuditIo): Promise<number> {
  let dbPath = defaultT3DbPath()
  if (args.length === 2 && args[0] === '--t3-db' && !args[1]?.startsWith('--')) dbPath = args[1] ?? dbPath
  else if (args.length > 0) {
    io.err(USAGE)
    return 2
  }
  let threads: AuditThread[]
  try {
    threads = (io.threads ?? defaultThreads)(dbPath)
  } catch (error) {
    io.err(`blocked-claims-audit: cannot read T3's database: ${errorMessage(error)}`)
    return 1
  }
  const states = new Map<string, Map<number, AuditStoryState>>()
  const stateOf = (subject: SubjectKey): AuditStoryState => states.get(repoOfStory(subject))?.get(Number(subject.slice(subject.lastIndexOf('#') + 1))) ?? { state: 'open', mergedPr: false }
  try {
    // One pass names the repos; the lookup per repo runs once.
    const repos = new Set(auditBlockedClaims(threads, () => ({ state: 'open', mergedPr: false })).claims.map((c) => repoOfStory(c.subject)))
    for (const repo of repos) states.set(repo, await (io.stories ?? defaultStories)(repo))
  } catch (error) {
    io.err(`blocked-claims-audit: cannot read GitHub: ${errorMessage(error)}`)
    return 1
  }
  const audit = auditBlockedClaims(threads, stateOf)
  for (const c of audit.claims) {
    io.out(`${c.subject}\t${c.state}\tthread ${c.threadId}\t${c.mergedPr ? 'merged PR closes it' : 'no merged PR'}\t${c.carriedDoneLine ? 'banner: loses autoClose' : 'no banner'}`)
  }
  io.out(`${audit.claims.length} listed, ${audit.loseAutoClose} lose autoClose, ${audit.closedWithoutPr} closed with no merged PR`)
  return 0
}
