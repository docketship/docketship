// docketship#140: docketship's own repo is public, and text written into it by a thread, a person or a bot (a `gh api` PATCH of a run note, a handoff section, a comment) never passes `fileStory`'s guard.
// The event is a webhook delivery (`onDeliveredText` of the hub's github) for an issue body, a PR body or a comment. When `redactOutbound` changes the text, the hub PATCHes the live text masked.
// The write reads the live text first, so an edit made after the delivery is masked and not overwritten. Our own PATCH comes back as an `edited` delivery with the masked text, which `redactOutbound`
// leaves unchanged, so one revision costs one write. `written` also stops a term that sits inside its own mask (`red` in `[redacted]`) from looping. A repo with no guard is never touched.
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

export interface PublicRedact {
  /** Masks the issue body, PR body or comment the delivery carries. A failure is logged and never thrown. */
  onDelivery(delivery: DeliveredText): Promise<void>
}

interface Target {
  /** The REST path of the text, relative to `repos/<repo>/`; both an issue's and a PR's body are edited as an issue. */
  path: string
  body: string
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The text the delivery carries and the REST path that edits it; null for an event, an action or a payload with no text to mask. */
function targetOf(event: string, state: unknown): Target | null {
  if (!isRecord(state)) return null
  const action = typeof state.action === 'string' ? state.action : ''
  if (action === 'deleted') return null
  if (event === 'issues' && isRecord(state.issue) && Number.isInteger(state.issue.number) && typeof state.issue.body === 'string') return { path: `issues/${String(state.issue.number)}`, body: state.issue.body }
  if (event === 'pull_request' && isRecord(state.pull_request) && Number.isInteger(state.pull_request.number) && typeof state.pull_request.body === 'string') return { path: `issues/${String(state.pull_request.number)}`, body: state.pull_request.body }
  if (event === 'issue_comment' && isRecord(state.comment) && Number.isInteger(state.comment.id) && typeof state.comment.body === 'string') return { path: `issues/comments/${String(state.comment.id)}`, body: state.comment.body }
  return null
}

/** The most masked texts remembered, oldest dropped first. */
const WRITTEN_CAP = 2_000

export function createPublicRedact(options: PublicRedactOptions): PublicRedact {
  /** Per `repo/path`: the masked text the hub last wrote. */
  const written = new Map<string, string>()
  /** Per `repo/path`: the run that last started, so two deliveries for one text run one after the other and the second reads what the first wrote. */
  const tails = new Map<string, Promise<void>>()

  const run = async (repo: string, key: string, path: string, guard: OutboundLeakOptions): Promise<void> => {
    if (!(await options.holds())) return
    const api = `repos/${repo}/${path}`
    const live = (JSON.parse((await options.gh.run(['api', api], { repo })).stdout) as { body?: string | null }).body ?? ''
    const masked = redactOutbound(live, guard)
    if (masked === live || written.get(key) === live) return
    if (!(await options.holds())) return
    await options.gh.run(['api', api, '-X', 'PATCH', '-f', `body=${masked}`], { repo })
    written.delete(key)
    written.set(key, masked)
    if (written.size > WRITTEN_CAP) written.delete(written.keys().next().value as string)
  }

  return {
    async onDelivery({ repo, event, state }) {
      const guard = options.guard(repo)
      if (guard === null) return
      const target = targetOf(event, state)
      // The delivered text decides whether anything is read: clean text costs no call.
      if (target === null || redactOutbound(target.body, guard) === target.body) return
      const key = `${repo.toLowerCase()}/${target.path}`
      const next = (tails.get(key) ?? Promise.resolve())
        .then(() => run(repo, key, target.path, guard))
        .catch((error: unknown) => options.warn(`hub public-redact: masking ${repo} ${target.path} failed: ${errorMessage(error)}`))
      tails.set(key, next)
      await next
      if (tails.get(key) === next) tails.delete(key)
    },
  }
}
