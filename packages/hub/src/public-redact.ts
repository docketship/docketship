// docketship#140: docketship's own repo is public, and text written into it by a thread, a person or a bot (a `gh api` PATCH of a run note, a handoff section, a comment) never passes `fileStory`'s guard.
// The event is a webhook delivery (`onDeliveredText` of the hub's github) for an issue body, a PR body or a comment. When `redactOutbound` changes the text, the hub PATCHes the live text masked.
// The write reads the live text first, so an edit made after the delivery is masked and not overwritten. Our own PATCH comes back as an `edited` delivery with the masked text, which `redactOutbound`
// leaves unchanged, so one revision costs one write. `written` also stops a term that sits inside its own mask (`red` in `[redacted]`) from looping. A repo with no guard is never touched.
// docketship#154: the same write covers a `pull_request_review_comment` (PATCH `pulls/comments/<id>`) and a `pull_request_review` (PUT `pulls/<n>/reviews/<id>`) delivery, and the issues and
// comments a backfill read carries (`onRead`): a write whose delivery the relay never sent reaches the hub only as that read, and a read's comment has no id, so the issue's comments are listed first.
import type { OutboundLeakOptions } from '../../../src/core/outbound-leak.ts'
import { redactOutbound } from '../../../src/core/outbound-leak.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import { errorMessage } from '../../../src/util/errors.ts'

/** One webhook delivery as the hub's github hands it on: the repo, the event name, and the state patch the relay captured. */
export interface DeliveredText {
  repo: string
  event: string
  state: unknown
}

export interface PublicRedactOptions {
  /** The hub's App-token `gh`: a write posts as the App. */
  gh: Pick<GitHubPort, 'run'>
  /** True while the store names this hub the github class's owner; asked immediately before each write. */
  holds: () => Promise<boolean>
  /** The masking options for a repo's text; null: the repo is not public to docketship, and nothing in it is read or written. */
  guard: (repo: string) => OutboundLeakOptions | null
  warn: (message: string) => void
}

/** The issues one backfill read wrote to the mirror: each issue's body and the bodies of its comments (a read carries no comment id). */
export interface ReadIssues {
  repo: string
  issues: ReadonlyArray<{ number: number; body: string; comments: ReadonlyArray<{ body: string }> }>
}

export interface PublicRedact {
  /** Masks the issue body, PR body, comment, review comment or review the delivery carries. A failure is logged and never thrown. */
  onDelivery(delivery: DeliveredText): Promise<void>
  /** Masks the body and comments of each issue a backfill read carries. A failure is logged and never thrown. */
  onRead(read: ReadIssues): Promise<void>
}

interface Target {
  /** The REST path of the text, relative to `repos/<repo>/`; both an issue's and a PR's body are edited as an issue. */
  path: string
  body: string
  /** The HTTP method that edits the text: GitHub edits a review with PUT and every other text with PATCH. */
  method: 'PATCH' | 'PUT'
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The text the delivery carries and the REST path that edits it; null for an event, an action or a payload with no text to mask. */
function targetOf(event: string, state: unknown): Target | null {
  if (!isRecord(state)) return null
  const action = typeof state.action === 'string' ? state.action : ''
  if (action === 'deleted') return null
  if (event === 'issues' && isRecord(state.issue) && Number.isInteger(state.issue.number) && typeof state.issue.body === 'string') return { path: `issues/${String(state.issue.number)}`, body: state.issue.body, method: 'PATCH' }
  if (event === 'pull_request' && isRecord(state.pull_request) && Number.isInteger(state.pull_request.number) && typeof state.pull_request.body === 'string') return { path: `issues/${String(state.pull_request.number)}`, body: state.pull_request.body, method: 'PATCH' }
  if (event === 'issue_comment' && isRecord(state.comment) && Number.isInteger(state.comment.id) && typeof state.comment.body === 'string') return { path: `issues/comments/${String(state.comment.id)}`, body: state.comment.body, method: 'PATCH' }
  if (event === 'pull_request_review_comment' && isRecord(state.comment) && Number.isInteger(state.comment.id) && typeof state.comment.body === 'string') return { path: `pulls/comments/${String(state.comment.id)}`, body: state.comment.body, method: 'PATCH' }
  if (event === 'pull_request_review' && isRecord(state.review) && Number.isInteger(state.review.id) && typeof state.review.body === 'string' && isRecord(state.pull_request) && Number.isInteger(state.pull_request.number)) {
    return { path: `pulls/${String(state.pull_request.number)}/reviews/${String(state.review.id)}`, body: state.review.body, method: 'PUT' }
  }
  return null
}

/** The most masked texts remembered, oldest dropped first. */
const WRITTEN_CAP = 2_000

export function createPublicRedact(options: PublicRedactOptions): PublicRedact {
  /** Per `repo/path`: the masked text the hub last wrote. */
  const written = new Map<string, string>()
  /** Per `repo/path`: the run that last started, so two deliveries for one text run one after the other and the second reads what the first wrote. */
  const tails = new Map<string, Promise<void>>()

  const run = async (repo: string, key: string, path: string, method: 'PATCH' | 'PUT', guard: OutboundLeakOptions): Promise<void> => {
    if (!(await options.holds())) return
    const api = `repos/${repo}/${path}`
    const live = (JSON.parse((await options.gh.run(['api', api], { repo })).stdout) as { body?: string | null }).body ?? ''
    const masked = redactOutbound(live, guard)
    if (masked === live || written.get(key) === live) return
    if (!(await options.holds())) return
    await options.gh.run(['api', api, '-X', method, '-f', `body=${masked}`], { repo })
    written.delete(key)
    written.set(key, masked)
    if (written.size > WRITTEN_CAP) written.delete(written.keys().next().value as string)
  }

  /** One masking run for `path`, queued behind any run already started for it. */
  const enqueue = async (repo: string, path: string, method: 'PATCH' | 'PUT', guard: OutboundLeakOptions): Promise<void> => {
    const key = `${repo.toLowerCase()}/${path}`
    const next = (tails.get(key) ?? Promise.resolve())
      .then(() => run(repo, key, path, method, guard))
      .catch((error: unknown) => options.warn(`hub public-redact: masking ${repo} ${path} failed: ${errorMessage(error)}`))
    tails.set(key, next)
    await next
    if (tails.get(key) === next) tails.delete(key)
  }

  /** The comments of one issue as GitHub lists them now; a comment the read carried has no id, so the listing names the ids to mask. */
  const listComments = async (repo: string, number: number): Promise<Array<{ id: number; body: string }>> => {
    const { stdout } = await options.gh.run(['api', `repos/${repo}/issues/${String(number)}/comments`, '--paginate', '--jq', '.[] | {id: .id, body: .body}'], { repo })
    const listed: Array<{ id: number; body: string }> = []
    for (const line of stdout.split('\n')) {
      if (line.trim() === '') continue
      const entry = JSON.parse(line) as { id?: unknown; body?: unknown }
      if (typeof entry.id === 'number' && Number.isInteger(entry.id)) listed.push({ id: entry.id, body: typeof entry.body === 'string' ? entry.body : '' })
    }
    return listed
  }

  return {
    async onDelivery({ repo, event, state }) {
      const guard = options.guard(repo)
      if (guard === null) return
      const target = targetOf(event, state)
      // The delivered text decides whether anything is read: clean text costs no call.
      if (target === null || redactOutbound(target.body, guard) === target.body) return
      await enqueue(repo, target.path, target.method, guard)
    },
    async onRead({ repo, issues }) {
      const guard = options.guard(repo)
      if (guard === null) return
      const dirty = (text: string): boolean => redactOutbound(text, guard) !== text
      for (const issue of issues) {
        if (dirty(issue.body)) await enqueue(repo, `issues/${String(issue.number)}`, 'PATCH', guard)
        if (!issue.comments.some((comment) => dirty(comment.body))) continue
        try {
          if (!(await options.holds())) return
          for (const comment of await listComments(repo, issue.number)) if (dirty(comment.body)) await enqueue(repo, `issues/comments/${String(comment.id)}`, 'PATCH', guard)
        } catch (error) {
          options.warn(`hub public-redact: listing the comments of ${repo}#${String(issue.number)} failed: ${errorMessage(error)}`)
        }
      }
    },
  }
}
