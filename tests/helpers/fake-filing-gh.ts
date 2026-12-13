// #4312: a GitHub that answers every `gh` call `story file` makes (the parent read, issue create, the sub-issue link, the `story related` reads, the body PATCH, the epic search) and the
// hub filers' own calls (issue list, comments). Every call is kept in `calls`. Epics a test seeds live in `epics`, apart from `issues`, so a filer test that
// reads `issues[0]` still reads the story it filed.
import { fakeGitHub } from './fakes/github.js'
import { failedRun } from './fakes/fault.js'

export interface FilingIssue {
  number: number
  title: string
  body: string
  labels: string[]
  state: 'open' | 'closed'
  parent: number | null
  comments: string[]
  /** docketship#172: the PR numbers `gh issue view --json closedByPullRequestsReferences` lists for this issue. */
  closedBy?: number[]
}

/** docketship#172: a PR as `gh pr view --json state,mergedAt` reads it. */
export interface FilingPr {
  state: 'OPEN' | 'MERGED' | 'CLOSED'
  mergedAt: string | null
}

/** An issue's database id differs from its number; the sub-issue link takes the id. */
const ID_BASE = 5_000_000

/** As `createGhPort` raises it: gh's stderr is the message. */
const refused = (stderr: string): Error => failedRun(stderr, stderr, 1)

const flagOf = (args: readonly string[], name: string): string | undefined => {
  const at = args.indexOf(name)
  return at < 0 ? undefined : args[at + 1]
}

export class FakeFilingGh {
  readonly issues: FilingIssue[] = []
  readonly epics: FilingIssue[] = []
  readonly calls: string[][] = []
  /** docketship#172: the PRs `pr view` answers for, by number. */
  readonly prs = new Map<number, FilingPr>()
  /** Candidate stories the `story related` path search returns, whatever the path. */
  pathHits: Array<{ number: number; title: string; state: string; closedAt: string | null }> = []
  /** Open PRs `pr list` returns, as `gh pr list --json number,title,headRefName,body,files` prints them. */
  openPrs: Array<{ number: number; title: string; headRefName: string; body: string; files: Array<{ path: string }> }> = []
  /** Every `gh issue close` the code under test ran. */
  readonly closes: Array<{ number: number; reason: string; comment: string }> = []
  /** Calls whose first words match one of these lists fail (the body PATCH, for one). */
  failOn: string[][] = []
  /** Labels the repo lacks: a read of one answers 404 until a create adds it (docketship#136). Every other label reads as present. */
  readonly absentLabels = new Set<string>()
  /** True makes every sub-issue link fail after the issue it links exists. */
  failLink = false
  /** The repo's labels, as `gh label list` returns them; `gh label create` adds one. */
  labelNames: string[] = []
  /** Sub-issues an epic holds that no test seeds as an issue, by epic number. */
  private readonly elsewhere = new Map<number, number>()
  private next: number

  constructor(readonly repo = 'docketship/docketship', firstNumber = 900) {
    this.next = firstNumber
  }

  /** An open epic a filer's title search finds. */
  seedEpic(title: string, number = 3858): FilingIssue {
    const epic: FilingIssue = { number, title, body: '', labels: ['epic'], state: 'open', parent: null, comments: [] }
    this.epics.push(epic)
    return epic
  }

  /** Gives epic `number` `total` more sub-issues, as GitHub counts them. */
  holdSubIssues(number: number, total: number): void {
    this.elsewhere.set(number, total)
  }

  private subIssueTotal(number: number): number {
    return (this.elsewhere.get(number) ?? 0) + this.issues.filter((i) => i.parent === number).length
  }

  /** Links `child` under `epic` as GitHub does: an epic takes 100 sub-issues, and a refused link leaves the child issue in place. */
  private link(child: FilingIssue, epic: number): void {
    if (this.failLink) throw refused('gh: Server Error (HTTP 502)')
    if (this.subIssueTotal(epic) >= 100) throw refused(`Failed to add sub-issue #${child.number} to parent #${epic}. Parent cannot have more than 100 sub-issues (addSubIssue)`)
    child.parent = epic
  }

  private all(): FilingIssue[] {
    return [...this.epics, ...this.issues]
  }

  private byNumber(number: number): FilingIssue {
    const found = this.all().find((i) => i.number === number)
    if (found === undefined) throw new Error(`fake gh: no issue #${number}`)
    return found
  }

  creates(): string[][] {
    return this.calls.filter((c) => c[0] === 'issue' && c[1] === 'create')
  }

  /** The `gh` the code under test runs. */
  readonly port = fakeGitHub({ run: (args) => this.handle([...args]) })

  private handle(args: string[]): string {
    this.calls.push(args)
    if (this.failOn.some((words) => words.every((w, i) => args[i] === w))) throw new Error(`fake gh: ${args.slice(0, 3).join(' ')} failed`)
    if (args[0] === 'label' && args[1] === 'list') return JSON.stringify(this.labelNames.map((name) => ({ name })))
    if (args[0] === 'label') {
      if (args[1] === 'create' && args[2] !== undefined && !this.labelNames.includes(args[2])) this.labelNames.push(args[2])
      return ''
    }
    if (args[0] === 'pr' && args[1] === 'list') return JSON.stringify(this.openPrs)
    if (args[0] === 'pr' && args[1] === 'view') {
      const held = this.prs.get(Number(args[2]))
      if (held === undefined) throw refused(`gh: Could not resolve to a PullRequest with the number of ${args[2]}. (HTTP 404)`)
      return JSON.stringify(held)
    }
    if (args[0] === 'issue' && args[1] === 'view') {
      const [owner, name] = this.repo.split('/')
      const held = this.byNumber(Number(args[2]))
      return JSON.stringify({ state: held.state.toUpperCase(), closedByPullRequestsReferences: (held.closedBy ?? []).map((number) => ({ number, repository: { name, owner: { login: owner } } })) })
    }
    if (args[0] === 'issue' && args[1] === 'close') {
      const number = Number(args[2])
      this.byNumber(number).state = 'closed'
      this.closes.push({ number, reason: flagOf(args, '--reason') ?? '', comment: flagOf(args, '--comment') ?? '' })
      return ''
    }
    if (args[0] === 'issue' && args[1] === 'list') {
      const label = flagOf(args, '--label')
      const search = flagOf(args, '--search') ?? ''
      const inTitle = /^(.*) in:title$/.exec(search)?.[1]
      const inBody = /^(.*) in:body$/.exec(search)?.[1]
      const state = flagOf(args, '--state') ?? 'open'
      if (inBody !== undefined) return JSON.stringify(this.pathHits)
      const listed = this.all().filter((i) => (state === 'all' || i.state === state) && (label === undefined || i.labels.includes(label)) && (inTitle === undefined || i.title.includes(inTitle)))
      return JSON.stringify(listed.map((i) => ({ number: i.number, title: i.title, url: `https://github.com/${this.repo}/issues/${i.number}`, state: i.state.toUpperCase(), closedAt: null, body: i.body })))
    }
    if (args[0] === 'issue' && args[1] === 'create') {
      const labels = args.flatMap((a, i) => (a === '--label' ? [args[i + 1] ?? ''] : []))
      const parent = flagOf(args, '--parent')
      const issue: FilingIssue = { number: this.next++, title: flagOf(args, '--title') ?? '', body: flagOf(args, '--body') ?? '', labels, state: 'open', parent: null, comments: [] }
      if (labels.includes('epic')) this.epics.push(issue)
      else this.issues.push(issue)
      // `gh issue create --parent` links after the create and prints no URL when the link fails.
      if (parent !== undefined) this.link(issue, Number(parent))
      return `https://github.com/${this.repo}/issues/${issue.number}\n`
    }
    if (args[0] !== 'api') throw new Error(`fake gh: unexpected call ${args.join(' ')}`)
    const path = args[1] === '--paginate' ? (args[2] ?? '') : (args.find((a) => a.startsWith('repos/')) ?? '')
    const labelRead = /^repos\/[^/]+\/[^/]+\/labels\/(.+)$/.exec(path)
    if (labelRead !== null && !args.includes('-X')) {
      if (this.absentLabels.has(decodeURIComponent(labelRead[1] ?? ''))) throw refused('gh: Not Found (HTTP 404)')
      return '{}'
    }
    if (/^repos\/[^/]+\/[^/]+\/labels$/.test(path) && args.includes('POST')) {
      this.absentLabels.delete((args.find((a) => a.startsWith('name=')) ?? '').slice('name='.length))
      return '{}'
    }
    const parent = /^repos\/.+\/issues\/(\d+)\/parent$/.exec(path)
    if (parent !== null) {
      const up = this.byNumber(Number(parent[1])).parent
      if (up === null) throw failedRun('gh failed', 'gh: Not Found (HTTP 404)', 1)
      return JSON.stringify({ number: up })
    }
    const children = /^repos\/.+\/issues\/(\d+)\/sub_issues/.exec(path)
    if (children !== null && args.includes('POST')) {
      const id = Number((args.find((a) => a.startsWith('sub_issue_id=')) ?? '').slice('sub_issue_id='.length))
      this.link(this.byNumber(id - ID_BASE), Number(children[1]))
      return '{}'
    }
    if (children !== null) return JSON.stringify(this.issues.filter((i) => i.parent === Number(children[1])).map((i) => ({ number: i.number, title: i.title, state: i.state })))
    const comments = /^repos\/.+\/issues\/(\d+)\/comments$/.exec(path)
    if (comments !== null) {
      this.byNumber(Number(comments[1])).comments.push((args.find((a) => a.startsWith('body=')) ?? '').slice('body='.length))
      return ''
    }
    const one = /^repos\/.+\/issues\/(\d+)$/.exec(path)
    if (one === null) throw new Error(`fake gh: unexpected call ${args.join(' ')}`)
    const issue = this.byNumber(Number(one[1]))
    if (args.includes('PATCH')) {
      const body = args.find((a) => a.startsWith('body='))
      if (body === undefined) throw new Error(`fake gh: a PATCH without a body= field: ${args.join(' ')}`)
      issue.body = body.slice('body='.length)
      return '{}'
    }
    return JSON.stringify({ id: ID_BASE + issue.number, number: issue.number, title: issue.title, state: issue.state, labels: issue.labels.map((name) => ({ name })), body: issue.body, sub_issues_summary: { total: this.subIssueTotal(issue.number) } })
  }
}
