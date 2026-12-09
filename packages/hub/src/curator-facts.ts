// docketship#4222 (reqts/lessons.md § Curator, step 2): the PR facts of one settled thread, read from GitHub on the repo's App token. The hub's `gh` answers four reads: the story's PR, the human review comments and review bodies on it,
// and the failing check runs on its head with the first line of each one's output. A read that fails rejects; the curator then leaves the run `pending` and a restart tries it again.
import type { GitHubPort } from '../../../src/ports/index.ts'
import { subjectOf as subjectOfThreadId } from '../../../src/core/work.ts'
import type { ThreadFacts } from './curator.ts'

type Gh = Pick<GitHubPort, 'run'>

export interface ThreadFactsOptions {
  gh: Gh
  /** The lessons the thread's brief carried. Empty until docketship#4073 puts the ids in the launch record. */
  carried?: (threadId: string) => ReadonlyArray<{ id: string; title: string }>
}

/** At most this many review comments and failing checks reach the model; the model reads a short input. */
const MAX_COMMENTS = 10
const MAX_FAILING = 8
const MAX_COMMENT_CHARS = 500
const MAX_LINE_CHARS = 300
const FAILED = new Set(['failure', 'timed_out'])

interface PrRef {
  number: number
  headSha: string
}

interface CheckRunRead {
  name: string
  id: number
  conclusion: string
  summary: string
  annotations: number
}

const cut = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`)
const firstLine = (text: string): string => text.split('\n').map((line) => line.trim()).find((line) => line !== '') ?? ''
const jsonLines = (stdout: string): unknown[] => stdout.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as unknown)

const HUMAN_COMMENTS_JQ = '.[] | select(.user.type == "User" and (.body | length) > 0) | .body | @json'
const CHECK_RUNS_JQ = '.check_runs[] | select(.conclusion == "failure" or .conclusion == "timed_out") | {name, id, conclusion, summary: (.output.summary // ""), annotations: (.output.annotations_count // 0)}'

/** The newest PR (highest number) whose body closes or refs the story. A search for the number also finds `#420`, so the body is matched on a word boundary. */
async function storyPr(gh: Gh, repo: string, story: number): Promise<PrRef | undefined> {
  const raw = (await gh.run(['pr', 'list', '--repo', repo, '--state', 'all', '--search', String(story), '--json', 'number,body,headRefOid', '--limit', '30'], { repo })).stdout
  const names = new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?)\\s+#${story}\\b`, 'i')
  const prs = (JSON.parse(raw === '' ? '[]' : raw) as Array<{ number: number; body: string | null; headRefOid: string }>).filter((pr) => names.test(pr.body ?? ''))
  const newest = prs.sort((a, b) => b.number - a.number)[0]
  return newest === undefined ? undefined : { number: newest.number, headSha: newest.headRefOid }
}

async function humanComments(gh: Gh, repo: string, pr: number): Promise<string[]> {
  const read = async (path: string): Promise<string[]> => jsonLines((await gh.run(['api', '--paginate', `repos/${repo}/pulls/${pr}/${path}`, '--jq', HUMAN_COMMENTS_JQ], { repo })).stdout).filter((body): body is string => typeof body === 'string')
  return [...(await read('comments')), ...(await read('reviews'))].slice(0, MAX_COMMENTS).map((body) => cut(body.trim(), MAX_COMMENT_CHARS))
}

async function failingChecks(gh: Gh, repo: string, sha: string): Promise<string[]> {
  const runs = (jsonLines((await gh.run(['api', '--paginate', `repos/${repo}/commits/${sha}/check-runs?per_page=100`, '--jq', CHECK_RUNS_JQ], { repo })).stdout) as CheckRunRead[]).filter((run) => FAILED.has(run.conclusion)).slice(0, MAX_FAILING)
  const out: string[] = []
  for (const run of runs) {
    let line = firstLine(run.summary)
    if (line === '' && run.annotations > 0) line = firstLine((await gh.run(['api', `repos/${repo}/check-runs/${run.id}/annotations`, '--jq', '.[0].message // ""'], { repo })).stdout)
    out.push(`${run.name}: ${cut(line === '' ? run.conclusion : line, MAX_LINE_CHARS)}`)
  }
  return out
}

/**
 * `facts(threadId)` for the curator. `subject` is the subject the hub resolved for the thread (its ledger knows adopted threads); without it the `dk.` thread id names it. A thread that names no story gets repo `*` and no facts.
 */
export function createThreadFacts(options: ThreadFactsOptions): (threadId: string, subject?: string) => Promise<ThreadFacts> {
  return async (threadId, subject) => {
    const carried = (options.carried?.(threadId) ?? []).map(({ id, title }) => ({ id, title }))
    const match = /^story:([^/]+\/[^#]+)#(\d+)$/.exec(subject ?? subjectOfThreadId(threadId) ?? '')
    if (match?.[1] === undefined || match[2] === undefined) return { repo: '*', reviewComments: [], failingChecks: [], carried }
    const repo = match[1]
    const pr = await storyPr(options.gh, repo, Number(match[2]))
    if (pr === undefined) return { repo, reviewComments: [], failingChecks: [], carried }
    const [reviewComments, failing] = await Promise.all([humanComments(options.gh, repo, pr.number), failingChecks(options.gh, repo, pr.headSha)])
    return { repo, reviewComments, failingChecks: failing, carried }
  }
}
