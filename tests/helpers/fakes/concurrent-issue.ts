// #432: one GitHub issue (a PR answers the same `repos/<r>/issues/<n>` path) whose body another writer can change between a hub writer's read and its write.
// `updated_at` moves with every write, as GitHub's does, so `editBody` (src/github-writes/body-edit.ts) can tell a body changed under it.
// A test hooks `afterRead` to record the concurrent edit: the Nth read answers the body as it stood, then another writer corrects a sentence, so a writer that
// computes its new body from that read and writes it back loses the correction.

import { createHash } from 'node:crypto'

export interface ConcurrentIssue {
  body: string
  state: 'open' | 'closed'
  /** Bumped by every write, in the `updated_at` the read answers. */
  clock: number
  /** The body of every PATCH, in order. */
  writes: string[]
  /** How many reads of the issue so far. */
  reads: number
  /** Another writer's edit: replaces `from` with `to` in the body and moves `updated_at`. */
  edit(from: string, to: string): void
  /** Answers `gh api repos/<r>/issues/<n>` (a read, or a PATCH with `body=`); null for any other call. */
  serve(args: readonly string[]): { stdout: string; stderr: string } | null
}

export function concurrentIssue(initial: string, hooks: { state?: 'open' | 'closed'; afterRead?: (read: number, issue: ConcurrentIssue) => void } = {}): ConcurrentIssue {
  const issue: ConcurrentIssue = {
    body: initial,
    state: hooks.state ?? 'open',
    clock: 0,
    writes: [],
    reads: 0,
    edit(from, to) {
      if (!issue.body.includes(from)) throw new Error(`the concurrent edit expects ${JSON.stringify(from)} in the body`)
      issue.body = issue.body.replace(from, to)
      issue.clock += 1
    },
    serve(args) {
      if (args[0] !== 'api' || !/^repos\/[^/]+\/[^/]+\/issues\/\d+$/.test(args[1] ?? '')) return null
      const reply = (value: unknown) => ({ stdout: JSON.stringify(value), stderr: '' })
      if (!args.includes('PATCH')) {
        issue.reads += 1
        const answer = reply({ body: issue.body, state: issue.state, updated_at: `2026-12-31T00:00:${String(issue.clock).padStart(2, '0')}Z`, html_url: `https://github.com/${(args[1] ?? '').split('/').slice(1, 3).join('/')}/issues/1` })
        hooks.afterRead?.(issue.reads, issue)
        return answer
      }
      const field = args.find((arg) => arg.startsWith('body='))
      if (field === undefined) throw new Error(`PATCH without a body= field: ${args.join(' ')}`)
      issue.body = field.slice('body='.length)
      issue.writes.push(issue.body)
      issue.clock += 1
      return reply({ body: issue.body })
    },
  }
  return issue
}

/**
 * The `updated_at` a fake issue answers when it keeps no clock: a value that changes exactly when the body or the state does, so a fake whose test edits `issue.body` directly
 * still shows `editBody` a body that moved under it.
 */
export const issueUpdatedAt = (body: string, state = ''): string => `2026-12-31T00:00:00Z#${createHash('sha1').update(`${state}\n${body}`).digest('hex').slice(0, 12)}`
