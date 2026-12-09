// docketship#824: the thread-side counts of `docketship audit`, ported from the 2026-10-24 run audit's analyze.ts
// (the run audit scripts). The question categories are regexes, as in that report, and no second grader checks them.
import type { AuditWindow, T3AuditThread, T3Item } from './types.js'

export type QuestionCategory = 'merge-approval' | 'spec-approval' | 'hook-or-gate-bypass' | 'bookkeeping' | 'infra-or-tool-startup' | 'genuine domain or product decision' | 'scope-choice' | 'other'

/** The categories a thread can settle on its own under `decide=guess` (Tier 0 and Tier 1 in the brief); each has a target of zero. */
export const TIER_ZERO_CATEGORIES: readonly QuestionCategory[] = ['bookkeeping', 'scope-choice', 'hook-or-gate-bypass']

export interface AuditQuestion {
  threadId: string
  at: string
  category: QuestionCategory
  /** `story-pr` for a merge question about an ordinary story PR; `floor` for a promotion, an epic-closing PR or a hold path. */
  sub: string
  /** The brief's Policy line read `merge=true`. */
  mergeBrief: boolean
}

interface Option { label: string; description?: string }

const FLOOR_MERGE = /promotion PR|promotion PRs|into prod\b|to prod\b|release PR|develop.{0,6}(->|to|into).{0,6}main|closes (the )?epic|epic-closing|migration|alembic|\.sql\b|webauthn|\bauth\b|sign-in|login/i

function classifyQuestion(header: string, q: string, opts: Option[]): { category: QuestionCategory; sub: string } {
  const labels = opts.map((o) => o.label).join(' | ')
  const head = `${header} ${q.slice(0, 260)}`
  if (/\b(Yes, )?(Claude )?(merge|merges|squash|land)\b.{0,20}(PR|pull|#\d)/i.test(labels) || /^\s*(Yes, )?(merge|squash|land)\b/i.test(labels) || /^\s*(Merge|Squash|Land|OK to merge)\b/i.test(q) || /\bmerge\b/i.test(header) || /\b(merge (PR|pull)|merge PR[_ #]?\d+|merge it|auto-merge)\b/i.test(q.slice(0, 160))) {
    return { category: 'merge-approval', sub: FLOOR_MERGE.test(q) ? 'floor' : 'story-pr' }
  }
  if (/\bapprove (the )?(story|#?\d)|Approve story|approval walkthrough|\bapprove as written\b|Done-when/i.test(head) || /^\s*(Yes, )?approve\b/i.test(labels)) return { category: 'spec-approval', sub: '' }
  if (/domain-reviewed|domain review/i.test(head)) return { category: 'hook-or-gate-bypass', sub: 'domain-reviewed' }
  if (/\bepic\b.{0,60}(none|no epic|fits|has no|held with)|no epic/i.test(head)) return { category: 'bookkeeping', sub: 'epic-link' }
  if (/\b(hook|preflight|record gate|bypass|--no-verify|moscow-review check|stop hook|pre-push|skip the check)/i.test(head)) return { category: 'hook-or-gate-bypass', sub: '' }
  if (/\b(docker|orbstack|colima|authenticat|login|log in|sso\b|token|credential|oauth|billing|usage limit|api key|ssh\b|vpn|tailscale|port \d{4}|dev server|gh auth|rclone|drive\b|scope granted|\bscope\b.{0,30}(token|workflow))/i.test(head)) return { category: 'infra-or-tool-startup', sub: '' }
  if (/\b(label|approved_by|PR body|PR title|PR description|comment|issue body|file an? (new )?issue|post (the |a |an )?(new )?issue|draft the issue|close (the )?(PR|issue|#|\d+)|## Parked|RESUME|reopen|re-open|rename|update the (issue|story)|issue draft|create the issue|post .{0,30}issues?|scheduled (check-back|task)|check-back|fix body)\b/i.test(`${head} ${labels}`)) return { category: 'bookkeeping', sub: '' }
  if (/\b(design|theme|font|dashboard|SKU|refrigerant|CFD|converg|threshold|pricing|entitlement|roles?\b|screenshot|MAPE|physics|validation|EOS|Munters|dataset|thickness|retention|sampl|fluid|routing|vault|color|layout|wording|JWT|secret)/i.test(head)) return { category: 'genuine domain or product decision', sub: '' }
  if (/\b(keep (it )?blocked|stay blocked|stays blocked|keep waiting|wait for #?\d+ to merge|re-check on)\b/i.test(`${head} ${labels}`)) return { category: 'scope-choice', sub: 'keep-blocked-or-wait' }
  if (/\b(which (story|issue|work|task|one|security)|next (story|issue|step|task|round)|what (should claude do )?next|\bnext\?|start (the )?next|pick up next|\bsplit\b|narrow|in this PR or|separate (PR|story)|\bstop here\b|blocked on|keep blocked|stack on)/i.test(`${head} ${labels}`)) return { category: 'scope-choice', sub: '' }
  return { category: 'other', sub: '' }
}

const text = (item: T3Item): string => (typeof item.payload.text === 'string' ? item.payload.text : '')
const inWindow = (at: string, window: AuditWindow): boolean => at >= window.since && at < window.until

function firstBrief(thread: T3AuditThread): string {
  return text(thread.items.find((i) => i.type === 'user_message') ?? { type: '', status: null, at: '', payload: {} })
}

/** Threads created in the window whose first message is a `Work story` brief. */
export function startedStories(threads: readonly T3AuditThread[], window: AuditWindow): T3AuditThread[] {
  return threads.filter((t) => inWindow(t.createdAt, window) && /^Work story/.test(firstBrief(t)))
}

/** Every question a thread asked in the window, one entry per question in an AskUserQuestion call. */
export function questionsOf(threads: readonly T3AuditThread[], window: AuditWindow): AuditQuestion[] {
  const out: AuditQuestion[] = []
  for (const thread of threads) {
    const mergeBrief = /Policy:[^\n]*\bmerge=true\b/.test(firstBrief(thread))
    for (const item of thread.items) {
      if (item.type !== 'user_input_request') continue
      const at = typeof item.payload.startedAt === 'string' ? item.payload.startedAt : item.at
      if (!inWindow(at, window)) continue
      const questions = Array.isArray(item.payload.questions) ? (item.payload.questions as Array<{ header?: string; question?: string; options?: Option[] }>) : []
      for (const q of questions) {
        const { category, sub } = classifyQuestion(q.header ?? '', q.question ?? '', q.options ?? [])
        out.push({ threadId: thread.threadId, at, category, sub, mergeBrief })
      }
    }
  }
  return out
}

/** A thread that failed on a provider error before it said or asked anything. */
function diedOnProviderError(thread: T3AuditThread): boolean {
  const spoke = thread.items.some((i) => (i.type === 'assistant_message' && text(i).trim() !== '') || i.type === 'user_input_request')
  return !spoke && thread.items.some((i) => i.type === 'error')
}

export interface ProviderDeaths { died: T3AuditThread[]; relaunched: number }

/** Story threads created in the window that died on a provider error, and how many have a later thread on the same story. */
export function providerDeaths(threads: readonly T3AuditThread[], window: AuditWindow): ProviderDeaths {
  const died = threads.filter((t) => inWindow(t.createdAt, window) && t.story !== null && diedOnProviderError(t))
  const relaunched = died.filter((t) => threads.some((o) => o.threadId !== t.threadId && o.repo === t.repo && o.story === t.story && o.createdAt > t.createdAt)).length
  return { died, relaunched }
}

const HARNESS_TEXT = /^(Your last reply ended with no recorded ending|\/goal\b|Check-back|Check the checks)/
const RESTART_TEXT = /^(continue|keep going|go on|carry on|resume|retry|try again|and\?|status|any update)/i

/** Short messages from the owner after a thread's brief ("Continue", "retry", "and?"), not the harness's own nudges. */
export function restartMessages(threads: readonly T3AuditThread[], window: AuditWindow): number {
  let count = 0
  for (const thread of threads) {
    const messages = thread.items.filter((i) => i.type === 'user_message')
    for (const message of messages.slice(1)) {
      if (!inWindow(message.at, window)) continue
      const body = text(message).trim()
      const id = typeof message.payload.messageId === 'string' ? message.payload.messageId : ''
      if (HARNESS_TEXT.test(body) || id.startsWith('limit-resume:') || id.startsWith('scheduled-task-message') || message.payload.createdBy === 'agent' || /^\/compact/.test(body)) continue
      if (body.length <= 30 || RESTART_TEXT.test(body)) count++
    }
  }
  return count
}
