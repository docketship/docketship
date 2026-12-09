// #1133/#1136/#1137: the reusable component. A transport (`relay`, a direct webhook, a replay) calls `ingest`; a
// consumer reads `issues`/`prs`/`meta` and follows `readAfter`. The router owns the reduce → save → change-log order;
// it never calls GitHub, so the component can run in any process and be tested with the memory store.
import { applyCommentEvent, applyDependencyEvent, applySubIssueEvent, issueNumbersOfEvent, type EdgeReduction } from './reduce-edge.js'
import { applyCheckEvent, applyPullRequestEvent, prLookupOfEvent, type PrReduction } from './reduce-pr.js'
import { applyIssuesEvent, type IssuesReduction } from './reduce.js'
import type { MirrorStore } from './store.js'
import type { IngestResult, MirrorChange, MirrorIssue, MirrorMeta, MirrorPr, WebhookEvent } from './types.js'

export interface GithubMirror {
  /** Applies one delivery. `applied: false` means this event has no reducer (or no held state), so the caller reads GitHub once. */
  ingest(event: WebhookEvent): Promise<IngestResult>
  issues(repo: string): Promise<MirrorIssue[]>
  issue(repo: string, number: number): Promise<MirrorIssue | null>
  prs(repo: string): Promise<MirrorPr[]>
  meta(repo: string): Promise<MirrorMeta | null>
  /** Called after a committed change; returns the unsubscribe. */
  subscribe(listener: (change: MirrorChange) => void): () => void
  /** The changes after `cursor`, oldest first, for a consumer that was not running during `ingest`. */
  readAfter(cursor: string | null, options?: { waitMs?: number }): Promise<Array<{ cursor: string; change: MirrorChange }>>
}

export interface GithubMirrorOptions {
  store: MirrorStore
  /**
   * docketship#3344: the consumer's own fields (`MirrorIssue.ext`) after an `issues` or `issue_comment` event the core reducer applied. It gets the issue as held before the event (undefined
   * for a new one), the issue after the reducer, and the event, and returns the issue to save. The core never reads or writes `ext`; a consumer that keeps fields there refreshes them here.
   */
  reduceExt?: (before: MirrorIssue | undefined, after: MirrorIssue, event: WebhookEvent) => MirrorIssue
  log?: (message: string) => void
}

const ISSUE_EVENTS = new Set(['issues', 'issue_comment', 'sub_issues', 'issue_dependencies'])
const PR_EVENTS = new Set(['pull_request', 'check_run', 'check_suite', 'status'])

type Reduction = Pick<IssuesReduction, 'changed' | 'removed' | 'needsBackfill'>

export function createGithubMirror(options: GithubMirrorOptions): GithubMirror {
  const { store } = options
  const log = options.log ?? (() => undefined)
  const listeners = new Set<(change: MirrorChange) => void>()
  const commit = async (event: WebhookEvent, kind: MirrorChange['kind'], reduced: Reduction & { issues?: MirrorIssue[]; prs?: MirrorPr[] }): Promise<IngestResult> => {
    if (reduced.changed.length === 0 && reduced.removed.length === 0) {
      return { applied: true, needsBackfill: reduced.needsBackfill, change: null }
    }
    if (kind === 'prs') await store.savePrs(event.repo, reduced.prs ?? [], reduced.changed, reduced.removed)
    else await store.saveIssues(event.repo, reduced.issues ?? [], reduced.changed, reduced.removed)
    const change: MirrorChange = { repo: event.repo, kind, numbers: reduced.changed, removed: reduced.removed }
    await store.appendChange(change)
    for (const listener of listeners) listener(change)
    return { applied: true, needsBackfill: reduced.needsBackfill, change }
  }

  /** docketship#4935: the one held PR a PR or check event can change, so a delivery parses that record and not the repo's whole set. */
  const heldPrsOf = async (event: WebhookEvent): Promise<MirrorPr[]> => {
    const { number, headSha } = prLookupOfEvent(event)
    const named = number === undefined ? null : await store.loadPr(event.repo, number)
    const held = named !== null || headSha === undefined ? named : await store.loadPrByHead(event.repo, headSha)
    return held === null ? [] : [held]
  }

  return {
    async ingest(event) {
      if (ISSUE_EVENTS.has(event.event)) {
        // docketship#2744: each reducer looks up only the issues the event names, so the router reads those and not the repo's whole set.
        const current = (await Promise.all(issueNumbersOfEvent(event).map((number) => store.loadIssue(event.repo, number)))).filter((held): held is MirrorIssue => held !== null)
        const reduced =
          event.event === 'issues'
            ? applyIssuesEvent(current, event)
            : event.event === 'issue_comment'
              ? applyCommentEvent(current, event)
              : event.event === 'sub_issues'
                ? applySubIssueEvent(current, event)
                : applyDependencyEvent(current, event)
        if (reduced === null) {
          log(`[mirror] ${event.id} ${event.repo}: ${event.event} needs a backfill`)
          return { applied: false, needsBackfill: true, change: null }
        }
        const { reduceExt } = options
        const reducedExt: EdgeReduction =
          reduceExt === undefined || (event.event !== 'issues' && event.event !== 'issue_comment')
            ? (reduced as EdgeReduction)
            : { ...reduced, issues: reduced.issues.map((after) => (reduced.changed.includes(after.number) ? reduceExt(current.find((held) => held.number === after.number), after, event) : after)) }
        return commit(event, 'issues', reducedExt)
      }
      if (PR_EVENTS.has(event.event)) {
        const current = await heldPrsOf(event)
        const reduced = event.event === 'pull_request' ? applyPullRequestEvent(current, event) : applyCheckEvent(current, event)
        if (reduced === null) {
          log(`[mirror] ${event.id} ${event.repo}: ${event.event} needs a backfill`)
          return { applied: false, needsBackfill: true, change: null }
        }
        return commit(event, 'prs', reduced as PrReduction)
      }
      // No reducer: the caller's existing delivery path reads GitHub once.
      return { applied: false, needsBackfill: false, change: null }
    },
    issues: (repo) => store.loadIssues(repo),
    issue: (repo, number) => store.loadIssue(repo, number),
    prs: (repo) => store.loadPrs(repo),
    meta: (repo) => store.loadMeta(repo),
    subscribe(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    // state-key: gh:changes
    readAfter: (cursor, options) => store.readAfter(cursor, options),
  }
}