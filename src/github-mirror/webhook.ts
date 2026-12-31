// #1133/#1134/#1136/#1137: the minimal state a webhook carries for the events the mirror can apply without a `gh`
// read. The relay and the direct webhook sources call this; the mirror/reducer validates the patch before use.

export type WebhookState = Record<string, unknown>

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const actionOf = (payload: Record<string, unknown>): { action?: string } => (typeof payload.action === 'string' ? { action: payload.action } : {})

/**
 * The state patch an event carries, or null when the mirror must read GitHub for it. Each patch holds only the slice
 * the reducer needs: an issue, a comment, the two sides of an edge, a PR, a check, or a commit status. A malformed payload sends none.
 */
export function webhookState(event: string, payload: unknown): WebhookState | null {
  if (!isRecord(payload)) return null
  const action = actionOf(payload)
  switch (event) {
    case 'issues': {
      const issue = payload.issue
      if (!isRecord(issue) || typeof issue.number !== 'number' || !Number.isInteger(issue.number) || issue.number <= 0) return null
      // docketship#3344: a `labeled` or `unlabeled` delivery names the label and the user who moved it; the picker adapter reads them to refresh `approvedBy`.
      const label = isRecord(payload.label) && typeof payload.label.name === 'string' ? { label: { name: payload.label.name } } : {}
      const sender = isRecord(payload.sender) && typeof payload.sender.login === 'string' ? { sender: { login: payload.sender.login, type: typeof payload.sender.type === 'string' ? payload.sender.type : '' } } : {}
      return { ...action, issue, ...label, ...sender }
    }
    case 'issue_comment':
      return isRecord(payload.issue) && isRecord(payload.comment) ? { ...action, issue: payload.issue, comment: payload.comment } : null
    case 'sub_issues':
      return isRecord(payload.sub_issue) && isRecord(payload.parent_issue) ? { ...action, sub_issue: payload.sub_issue, parent_issue: payload.parent_issue } : null
    case 'issue_dependencies':
      return isRecord(payload.blocked_issue) && isRecord(payload.blocking_issue)
        ? { ...action, blocked_issue: payload.blocked_issue, blocking_issue: payload.blocking_issue }
        : null
    // STL-11: only the body, so the hub can tell a docketship marker from a person's review text; the mirror reads neither event's patch.
    // docketship#154: plus the id the hub edits the text by (and, for a review, the PR number its path names), so it can mask a private term in the public repo.
    case 'pull_request_review_comment': {
      if (!isRecord(payload.comment) || typeof payload.comment.body !== 'string') return null
      const id = Number.isInteger(payload.comment.id) ? { id: payload.comment.id } : {}
      return { ...action, comment: { ...id, body: payload.comment.body } }
    }
    case 'pull_request_review': {
      if (!isRecord(payload.review) || typeof payload.review.body !== 'string') return null
      const id = Number.isInteger(payload.review.id) ? { id: payload.review.id } : {}
      const pull = isRecord(payload.pull_request) && Number.isInteger(payload.pull_request.number) ? { pull_request: { number: payload.pull_request.number } } : {}
      return { ...action, ...pull, review: { ...id, body: payload.review.body } }
    }
    case 'pull_request':
      return isRecord(payload.pull_request) ? { ...action, pull_request: payload.pull_request } : null
    case 'check_run':
      return isRecord(payload.check_run) ? { ...action, check_run: payload.check_run } : null
    case 'check_suite':
      return isRecord(payload.check_suite) ? { ...action, check_suite: payload.check_suite } : null
    case 'status':
      // #2200: a commit status names a commit (not a PR), so the patch carries the SHA, its context and state, and the branches at that SHA.
      return typeof payload.sha === 'string' && payload.sha !== '' && typeof payload.context === 'string' && typeof payload.state === 'string'
        ? { sha: payload.sha, context: payload.context, state: payload.state, branches: Array.isArray(payload.branches) ? payload.branches : [] }
        : null
    // docketship#431: a push names the branch it moved and whether it created or deleted it, so the hub reads that one branch and does not wait for a backfill. A tag push (`refs/tags/...`) carries none.
    case 'push': {
      if (typeof payload.ref !== 'string' || !payload.ref.startsWith('refs/heads/') || payload.ref === 'refs/heads/') return null
      return { ref: payload.ref, created: payload.created === true, deleted: payload.deleted === true }
    }
    case 'repository': {
      const repository = payload.repository
      if (!isRecord(repository) || typeof repository.full_name !== 'string') return null
      return { ...action, repository, ...(isRecord(payload.changes) ? { changes: payload.changes } : {}) }
    }
    default:
      return null
  }
}