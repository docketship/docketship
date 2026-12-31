// A GitHub that holds issues behind the `gh` runner the marker sync takes. `gh api repos/R/issues/N --jq ...` answers the issue's live
// `{ body, state, state_reason }` (or the raw body for `--jq .body`); `gh api repos/R/issues/N -X PATCH -f body=...` replaces the body; `gh api repos/R/issues?state=all` lists every issue.
// #897: an issue also holds comments. `repos/R/issues/N/comments` lists (`--paginate`) and posts them; `repos/R/issues/comments/ID` edits and deletes one. Reads and writes are recorded in `calls`.
import fs from 'node:fs'
import { issueUpdatedAt } from './fakes/concurrent-issue.js'
import { fakeGitHub } from './fakes/github.js'

export interface FakeIssue {
  repo: string
  number: number
  state: 'open' | 'closed'
  stateReason: 'completed' | 'not_planned' | 'duplicate' | 'reopened' | null
  body: string
  /** The issue's comments in posting order; the fake assigns each an id. */
  comments?: Array<{ id: number; body: string }>
}

const valueOf = (args: string[], flags: string[]): string | undefined => {
  for (const flag of flags) {
    const at = args.indexOf(flag)
    const value = at >= 0 ? args[at + 1] : undefined
    if (value !== undefined) return value.startsWith('body=@') ? fs.readFileSync(value.slice('body=@'.length), 'utf8') : value.startsWith('body=') ? value.slice('body='.length) : value
  }
  return undefined
}

export class FakeIssuesGithub {
  readonly issues: FakeIssue[] = []
  readonly calls: string[][] = []
  /** Issue numbers whose writes (a body PATCH or a comment post, edit or delete) fail with this message. */
  readonly failPatch = new Map<number, string>()
  /** #896: runs before an issue GET answers, with the issue and how many GETs it has had; a test uses it to land a foreign edit between two reads. */
  beforeRead?: (issue: FakeIssue, reads: number) => void
  /** #896: runs after a body PATCH lands, with the issue and how many PATCHes it has had; a test uses it to drop the edit just written. */
  afterPatch?: (issue: FakeIssue, patches: number) => void
  private readonly readCounts = new Map<string, number>()
  private readonly patchCounts = new Map<string, number>()
  private nextCommentId = 9000
  /** Runs just before the fake takes a write, so a test can land a human edit between the bridge's read and its write. */
  beforeWrite: (() => void) | null = null

  add(issue: FakeIssue): FakeIssue {
    issue.comments ??= []
    this.issues.push(issue)
    return issue
  }

  find(repo: string, number: number): FakeIssue {
    const found = this.issues.find((i) => i.repo === repo && i.number === number)
    if (found === undefined) throw new Error(`fake gh: no issue ${repo}#${number}`)
    return found
  }

  /** PATCHes to an issue body (not to a comment). */
  get patches(): string[][] {
    return this.calls.filter((c) => c.includes('PATCH') && c.some((a) => /^repos\/.+\/issues\/\d+$/.test(a)))
  }

  /** Every write the fake took: PATCH, POST or DELETE. */
  get writes(): string[][] {
    return this.calls.filter((c) => c.includes('PATCH') || c.includes('POST') || c.includes('DELETE') || (c.includes('-f') && c.some((a) => a.endsWith('/comments'))))
  }

  /** The `docketship:status` comments of one issue, oldest first. */
  statusComments(repo: string, number: number): string[] {
    return (this.find(repo, number).comments ?? []).map((c) => c.body).filter((b) => b.includes('<!-- docketship:status'))
  }

  /** The GitHub port over this fake: `run` for the bridge, `runSync` for the CLIs. */
  readonly gh = fakeGitHub({ run: (args) => this.handle([...args]) })

  /** The text of every status comment posted or edited so far, oldest first. */
  get statusWrites(): string[] {
    return this.calls.flatMap((args) => args.filter((a) => a.startsWith('body=<!-- docketship:status')).map((a) => a.slice('body='.length)))
  }

  private handle(args: string[]): string {
    this.calls.push(args)
    if (args.some((a) => ['PATCH', 'POST', 'DELETE'].includes(a)) || (args.includes('-f') && args.some((a) => a.endsWith('/comments')))) this.beforeWrite?.()
    // `gh issue close` and `gh issue comment` are recorded and answer nothing; the tests that need their effect set the issue's state themselves.
    if (args[0] !== 'api') return ''
    const path = args.find((a) => a.startsWith('repos/')) ?? ''
    const listed = /^repos\/(.+)\/issues\?/.exec(path)
    if (listed !== null) {
      // `--paginate --jq '.[] | {...}'`: one JSON object per line.
      return this.issues.filter((i) => i.repo === listed[1]).map((i) => JSON.stringify({ number: i.number, body: i.body, state: i.state, state_reason: i.stateReason })).join('\n')
    }
    // Label calls (`DELETE .../labels/on-hold`) are recorded and answer nothing.
    if (/\/issues\/\d+\/labels(\/|$)/.test(path)) return '{}'
    const comment = /^repos\/(.+)\/issues\/comments\/(\d+)$/.exec(path)
    if (comment !== null) {
      const id = Number(comment[2])
      const owner = this.issues.find((i) => i.repo === comment[1] && (i.comments ?? []).some((c) => c.id === id))
      if (owner === undefined) throw new Error(`fake gh: no comment ${id}`)
      const comments = owner.comments ?? []
      const failure = this.failPatch.get(owner.number)
      if (failure !== undefined && (args.includes('PATCH') || args.includes('DELETE'))) throw new Error(failure)
      if (args.includes('DELETE')) owner.comments = comments.filter((c) => c.id !== id)
      else if (args.includes('PATCH')) comments.find((c) => c.id === id)!.body = valueOf(args, ['-f', '-F']) ?? ''
      return '{}'
    }
    const thread = /^repos\/(.+)\/issues\/(\d+)\/comments$/.exec(path)
    if (thread !== null) {
      const issue = this.find(thread[1] as string, Number(thread[2]))
      if (args.includes('-f') || args.includes('-F')) {
        const failure = this.failPatch.get(issue.number)
        if (failure !== undefined) throw new Error(failure)
        const created = { id: this.nextCommentId++, body: valueOf(args, ['-f', '-F']) ?? '' }
        issue.comments!.push(created)
        return JSON.stringify({ id: created.id })
      }
      // `--paginate --jq '.[] | {id, body}'`: one JSON object per line.
      return (issue.comments ?? []).map((c) => JSON.stringify({ id: c.id, body: c.body })).join('\n')
    }
    const target = /^repos\/(.+)\/issues\/(\d+)$/.exec(path)
    if (target === null) throw new Error(`fake gh: unexpected call ${args.join(' ')}`)
    const issue = this.find(target[1] as string, Number(target[2]))
    if (args.includes('PATCH')) {
      const failure = this.failPatch.get(issue.number)
      if (failure !== undefined) throw new Error(failure)
      issue.body = valueOf(args, ['-f', '-F']) ?? issue.body
      const key = `${issue.repo}#${issue.number}`
      this.patchCounts.set(key, (this.patchCounts.get(key) ?? 0) + 1)
      this.afterPatch?.(issue, this.patchCounts.get(key) as number)
      return '{}'
    }
    const readKey = `${issue.repo}#${issue.number}`
    this.readCounts.set(readKey, (this.readCounts.get(readKey) ?? 0) + 1)
    this.beforeRead?.(issue, this.readCounts.get(readKey) as number)
    if (args[args.indexOf('--jq') + 1] === '.body') return `${issue.body}\n`
    return JSON.stringify({ body: issue.body, state: issue.state, state_reason: issue.stateReason, updated_at: issueUpdatedAt(issue.body, issue.state) })
  }
}
