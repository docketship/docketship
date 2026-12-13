// Story #1207: `docketship story related <owner/repo> <N>` lists the stories and PRs a story's author should check for a
// shared assumption before writing `## Related`: stories under the same epic, open and recently closed stories that cite one
// of the same repo paths, and open PRs whose changed files include one of those paths. It judges nothing; the thread reads
// each candidate and writes agrees or conflicts.
import { z } from 'zod'
import { ports, type GitHubPort } from '../../ports/index.js'
import { citedRepoPaths } from '../../core/issue-body.js'
import { ghPort } from '../../producer/issue-graph/fetch.js'
import { isOwnPr, touches } from '../../github-writes/story-pr.js'
import type { RelatedCandidate } from '../../core/overlap.js'

const RECENT_CLOSED_DAYS = 60
/** A hot file (src/launch/start.ts) is cited by most stories; past this many issue lines the rest collapse into one count line. */
const MAX_CANDIDATES = 20

export interface StoryRelatedIo {
  gh: Pick<GitHubPort, 'run'>
  now: Date
  out(text: string): void
  err(text: string): void
}

const USAGE = 'usage: docketship story related <owner/repo> <issue number>\n'

const IssueSchema = z.object({ number: z.number().int(), body: z.string().nullable() })
const ParentSchema = z.object({ number: z.number().int() })
const SubIssuesSchema = z.array(z.object({ number: z.number().int(), title: z.string(), state: z.string() }))
const ListedSchema = z.array(z.object({ number: z.number().int(), title: z.string(), state: z.string(), closedAt: z.string().nullable() }))
const PrsSchema = z.array(z.object({ number: z.number().int(), title: z.string(), headRefName: z.string(), body: z.string().nullable(), files: z.array(z.object({ path: z.string() })) }))

interface Candidate {
  title: string
  state: string
  closedAt: string | null
  reasons: string[]
}

function isNotFound(error: unknown): boolean {
  const stderr: unknown = typeof error === 'object' && error !== null && 'stderr' in error ? error.stderr : undefined
  const text = typeof stderr === 'string' ? stderr : Buffer.isBuffer(stderr) ? stderr.toString('utf8') : ''
  return /\b404\b/.test(text)
}

export async function parentOf(repo: string, number: number, gh: Pick<GitHubPort, 'run'>): Promise<number | null> {
  try {
    return ParentSchema.parse(JSON.parse((await gh.run(['api', `repos/${repo}/issues/${number}/parent`])).stdout)).number
  } catch (error) {
    if (isNotFound(error)) return null
    throw error
  }
}

/** What `story related` looks up for: a filed story (`number`, whose body and epic are read) or a draft that has no issue yet (`number` null). */
export interface RelatedSubject {
  number: number | null
  body: string
  /** The epic the story sits under; null when it has none. */
  epic: number | null
}

/** #166: the lookup's text and the candidates it names, for `story related`, `story file` and `done-check --lint`. */
export interface RelatedLookup {
  text: string
  candidates: RelatedCandidate[]
  /** The cited paths whose issue search failed; the candidates may be missing issues that cite them. */
  failedSearches: string[]
}

/** Story #4312: the lookup's text for `number` in `repo` (candidate lines, or one `no candidates found` line), shared by `story related` and `story file`. */
export async function findRelated(gh: Pick<GitHubPort, 'run'>, repo: string, number: number, now: Date): Promise<string> {
  const issue = IssueSchema.parse(JSON.parse((await gh.run(['api', `repos/${repo}/issues/${number}`])).stdout))
  return (await lookupRelated(gh, repo, { number, body: issue.body ?? '', epic: await parentOf(repo, number, gh) }, now)).text
}

/** #166: the same lookup for a subject the caller already holds, so a draft with no issue number yet gets its candidates before the story is filed. */
export async function lookupRelated(gh: Pick<GitHubPort, 'run'>, repo: string, subject: RelatedSubject, now: Date): Promise<RelatedLookup> {
  const { number, epic } = subject
  const paths = citedRepoPaths(subject.body)
  const candidates = new Map<number, Candidate>()
  const add = (n: number, title: string, state: string, closedAt: string | null, reason: string): void => {
    if (n === number) return
    const existing = candidates.get(n)
    if (existing === undefined) candidates.set(n, { title, state, closedAt, reasons: [reason] })
    else if (!existing.reasons.includes(reason)) existing.reasons.push(reason)
  }

  if (epic !== null) {
    for (const sibling of SubIssuesSchema.parse(JSON.parse((await gh.run(['api', `repos/${repo}/issues/${epic}/sub_issues?per_page=100`])).stdout))) {
      add(sibling.number, sibling.title, sibling.state.toLowerCase(), null, `same epic #${epic}`)
    }
  }

  const cutoff = now.getTime() - RECENT_CLOSED_DAYS * 24 * 60 * 60 * 1000
  const failed: string[] = []
  for (const path of paths) {
    let listed: z.infer<typeof ListedSchema>
    try {
      listed = ListedSchema.parse(JSON.parse((await gh.run(['issue', 'list', '--repo', repo, '--state', 'all', '--search', `${path} in:body`, '--json', 'number,title,state,closedAt', '--limit', '50'])).stdout))
    } catch {
      // One failed search (a rate limit on a story citing many paths) leaves the rest of the listing intact.
      failed.push(path)
      continue
    }
    for (const found of listed) {
      const state = found.state.toLowerCase()
      if (state !== 'open' && (found.closedAt === null || Date.parse(found.closedAt) < cutoff)) continue
      add(found.number, found.title, state, found.closedAt, `cites ${path}`)
    }
  }

  // More shared reasons first, then open before closed, then the newest issue.
  const ranked = [...candidates.entries()].sort(
    ([a, ca], [b, cb]) => cb.reasons.length - ca.reasons.length || Number(cb.state === 'open') - Number(ca.state === 'open') || b - a,
  )
  const lines = ranked
    .slice(0, MAX_CANDIDATES)
    .map(([n, c]) => `#${n} ${c.state}${c.state === 'open' || c.closedAt === null ? '' : ` ${c.closedAt.slice(0, 10)}`} "${c.title}": ${c.reasons.join('; ')}`)
  const named: RelatedCandidate[] = ranked.slice(0, MAX_CANDIDATES).map(([n, c]) => ({ number: n, title: c.title, pr: false, reason: c.reasons.join('; ') }))

  if (ranked.length > MAX_CANDIDATES) lines.push(`... ${ranked.length - MAX_CANDIDATES} more candidates with fewer shared reasons, closed, or older`)

  if (paths.length > 0) {
    const prs = PrsSchema.parse(JSON.parse((await gh.run(['pr', 'list', '--repo', repo, '--state', 'open', '--json', 'number,title,headRefName,body,files', '--limit', '100'])).stdout))
    for (const pr of prs.filter((p) => number === null || !isOwnPr(p, number)).sort((a, b) => a.number - b.number)) {
      const hit = paths.find((cited) => pr.files.some((f) => touches(f.path, cited)))
      if (hit === undefined) continue
      const changed = pr.files.find((f) => touches(f.path, hit))?.path ?? hit
      lines.push(`PR #${pr.number} "${pr.title}": changes ${changed}`)
      named.push({ number: pr.number, title: pr.title, pr: true, reason: `changes ${changed}` })
    }
  }

  for (const path of failed) lines.push(`search failed for ${path}`)

  if (lines.length === 0) {
    const epicSearch = epic === null ? 'parent epic lookup found no epic' : `siblings under epic #${epic}`
    const pathSearch = paths.length === 0 ? 'no cited repo paths, so no path or PR search' : `issues (open, closed within ${RECENT_CLOSED_DAYS} days) and open PRs for ${paths.join(', ')}`
    return { text: `no candidates found; search run: ${epicSearch}; ${pathSearch}\n`, candidates: [], failedSearches: failed }
  }
  return { text: `${lines.join('\n')}\n`, candidates: named, failedSearches: failed }
}

export async function runStoryRelated(argv: string[], io: StoryRelatedIo): Promise<number> {
  const [repo, raw, ...extra] = argv
  const number = raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : null
  if (repo === undefined || !/^[^/\s]+\/[^/\s]+$/.test(repo) || number === null || extra.length > 0) {
    io.err(USAGE)
    return 2
  }
  io.out(await findRelated(io.gh, repo, number, io.now))
  return 0
}

/** The `story` subcommand of `docketship`, against the real `gh`: `story related` and `story file`. */
export async function storyMain(argv: string[]): Promise<number> {
  if (argv[0] === 'file') return (await import('./story-file-cli.js')).storyFileMain(argv.slice(1))
  if (argv[0] === 'move') return (await import('./story-move-cli.js')).storyMoveMain(argv.slice(1))
  if (argv[0] !== 'related') {
    process.stderr.write(`${USAGE}       docketship story file <owner/repo> --parent <epic number> --title <title> --body-file <path>\n       docketship story move <from-repo> <to-repo> <N>... [--parent <epic>] [--branch <name>] [--repo-dir <dir>]\n       docketship story edges <owner/repo>\n`)
    return 2
  }
  // gh's own stderr stays out of the listing: a story with no epic answers the parent lookup with a 404, which parentOf expects.
  return runStoryRelated(argv.slice(1), { gh: ghPort, now: new Date(ports().clock.now()), out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t) })
}
