import type { ActionTarget, NearbyPr } from '../../packages/hub/src/rows/action-target.js'
import { FULL_PROFILE, type ProviderProfile } from '../core/provider-profile.js'
import { issueStatusCommand, renderAction, ruleVars, usableLayers, type TemplateOverride, type VariableRecorder } from './templates.js'

import { parseIssueUrl } from '../github-writes/issue-ref.js'
import { ownerName } from '../core/owner.js'
// INBOX-11 (reqts/thread-on-this.md): the context bundle every first message ends with.

export type Intent = 'start' | 'answer' | 'review' | 'define' | 'repro' | 'approve' | 'verify' | 'unblock' | 'thread' | 'discuss' | 'fix'

/** A settled thread linked to the subject or a neighbor; `finalText` is its last finished assistant message. */
export interface HistoryThread {
  threadId: string
  title: string
  finalText: string | null
}

/** INBOX-11: history could not be read; the bundle says so instead of claiming there are no threads. */
interface HistoryUnavailable {
  unavailable: string
}
export type History = HistoryThread[] | HistoryUnavailable

/** INBOX-11: per-field byte caps; the tight set is the second try when the normal set overflows the message cap. */
interface Limits {
  title: number
  url: number
  reason: number
  id: number
  itemTitle: number
  items: number
}
const NORMAL: Limits = { title: 150, url: 160, reason: 120, id: 70, itemTitle: 60, items: 5 }
const TIGHT: Limits = { title: 60, url: 100, reason: 60, id: 50, itemTitle: 30, items: 2 }

/**
 * INBOX-11: the "Thread on this" brief line and bundle stay under this many UTF-8 bytes.
 * BRIEF-4: the work rules and contract text the template appends sit outside this cap;
 * `threadBriefBytes` measures what the cap bounds.
 */
const THREAD_MESSAGE_BYTES = 2048
const FULL_ENTRIES = 3
const LISTED_ENTRIES = 10
const EXCERPT_CHARS = 500
const TITLE_CHARS = 100
/** A `dk.<base64url subject>.<uuid>` thread id (#311) runs about 70 bytes and longer for a long subject; a cut id cannot be opened. */
const THREAD_ID_BYTES = 128

const encoder = new TextEncoder()
const byteLength = (text: string): number => encoder.encode(text).length

/** The work-graph key a thread_subject row stores for a row (`story:`, `epic:`, `pr:` and `env:` keys); an epic target keeps its own key so the epic row sees its launches. */
export function subjectKey(option: ActionTarget): string {
  if (option.kind === 'pr' || option.kind === 'env' || option.kind === 'error') return option.id
  return option.rung === 'epic' ? `epic:${option.id}` : `story:${option.id}`
}

/** One-hop keys whose threads join the row's history: a PR's closed issues and base env, a story's epic and blockers. */
export function neighborKeys(option: ActionTarget): string[] {
  if (option.kind === 'env' || option.kind === 'error') return []
  if (option.kind === 'pr') {
    const repo = /^pr:(.+)#\d+$/.exec(option.id)?.[1]
    const base = repo === undefined || option.baseRef === undefined ? [] : [`env:${repo}@${option.baseRef}`]
    return [...(option.closes ?? []).map((c) => `story:${c.id}`), ...base]
  }
  return [...option.blockedBy.map((id) => `story:${id}`), ...(option.parentId === null ? [] : [`epic:${option.parentId}`])]
}

/** Collapses whitespace and cuts to `chars` code points (never inside a surrogate pair). */
function cut(text: string, chars: number): string {
  const points = [...text.replace(/\s+/g, ' ').trim()]
  if (points.length <= chars) return points.join('')
  return `${points.slice(0, Math.max(0, chars - 1)).join('').trimEnd()}…`
}

/** Collapses whitespace and cuts to at most `maxBytes` UTF-8 bytes on a code point boundary, ending in an ellipsis when cut. */
function cutBytes(text: string, maxBytes: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (byteLength(flat) <= maxBytes) return flat
  const ELLIPSIS = 3
  if (maxBytes < ELLIPSIS) return ''
  let used = ELLIPSIS
  let out = ''
  for (const point of flat) {
    const size = byteLength(point)
    if (used + size > maxBytes) break
    out += point
    used += size
  }
  return `${out.trimEnd()}…`
}

/** At most `chars` code points and `maxBytes` bytes. */
function cutToBytes(text: string, chars: number, maxBytes: number): string {
  return cutBytes(cut(text, chars), maxBytes)
}

/** docketship#726: the Intent line of a Start the bridge's autostart tick pressed; nobody is watching the thread. */
const AUTOSTART_START_LINE = "start (the bridge's autostart tick pressed Start on this story; nobody is watching, so park questions instead of asking)"

/** docketship#823: the Intent line of a Fix the bridge's autostart tick pressed on a red story PR. */
const AUTOSTART_FIX_LINE = "fix (the bridge's autostart tick pressed Fix on this PR; nobody is watching, so park questions instead of asking)"

const intentLine = (): Record<Intent, string> => ({
  start: 'start (' + ownerName() + ' pressed Start on this story)',
  answer: 'answer (' + ownerName() + ' pressed Answer on this story)',
  review: 'review (' + ownerName() + ' pressed Review on this story)',
  define: 'define (' + ownerName() + ' pressed Define on this story)',
  repro: 'repro (' + ownerName() + ' pressed Repro on this defect)',
  approve: 'approve (' + ownerName() + ' pressed Approve on this story)',
  verify: 'verify (' + ownerName() + ' pressed Verify on this epic)',
  unblock: 'unblock (' + ownerName() + ' pressed Unblock on this story)',
  thread: 'thread (' + ownerName() + ' pressed "Thread on this" on this row; do what they ask next)',
  discuss: 'discuss (' + ownerName() + ' pressed Discuss in T3 on this card; investigate and answer their questions, change nothing)',
  fix: 'fix (' + ownerName() + ' pressed Fix on this row)',
})

function subjectLines(option: ActionTarget, l: Limits): string[] {
  const type = option.kind ?? 'story'
  const lines = [`Subject: ${type} ${cutBytes(option.id, l.url)} "${cutBytes(option.title, l.title)}"`]
  if (option.url !== undefined) lines.push(`URL: ${cutBytes(option.url, l.url)}`)
  lines.push(`State: ${option.status}${option.blockedReason === undefined ? '' : ` (${cutBytes(option.blockedReason, l.reason)})`}`)
  return lines
}

const RELATION_TEXT: Record<NearbyPr['relation'], string> = { 'names-story': 'names this story', after: 'closes a story this one waits on', sibling: 'epic sibling' }

/** #538: the open PRs around a story, one line each: state, base and head branch, the stories it closes, and why it is near. */
function nearbyPrLines(prs: readonly NearbyPr[], l: Limits): string {
  if (prs.length === 0) return 'Open PRs: none'
  const line = (p: NearbyPr): string => {
    const state = [p.draft ? 'draft' : '', p.conflicting ? 'conflicting' : ''].filter((x) => x !== '').join(', ') || 'open'
    const closes = p.closes.length === 0 ? '' : `, closes ${p.closes.slice(0, 2).map((id) => cutBytes(id, l.id)).join(' ')}`
    return `${cutBytes(p.id, l.id)} "${cutBytes(p.title, l.itemTitle)}": ${state}, base ${cutBytes(p.baseRef, l.id)}, head ${cutBytes(p.headRef, l.id)}${closes} (${RELATION_TEXT[p.relation]})`
  }
  const more = prs.length > l.items ? [`and ${prs.length - l.items} more`] : []
  return ['Open PRs:', ...prs.slice(0, l.items).map(line), ...more].join('\n  - ')
}

function neighborLines(option: ActionTarget, l: Limits): string[] {
  const lines: string[] = []
  if (option.kind === 'pr') {
    const closes = option.closes ?? []
    lines.push(
      closes.length === 0
        ? 'Closes: none'
        : `Closes: ${closes.slice(0, l.items).map((c) => `${cutBytes(c.id, l.id)} "${cutBytes(c.title, l.itemTitle)}"`).join('; ')}${closes.length > l.items ? `; and ${closes.length - l.items} more` : ''}`,
    )
    if (option.baseRef !== undefined) lines.push(`Base branch: ${cutBytes(option.baseRef, l.id)}`)
  } else if (option.kind !== 'env') {
    if (option.parentId !== null) lines.push(`Epic: ${cutBytes(option.parentId, l.id)}${option.epicUrl === undefined ? '' : ` ${cutBytes(option.epicUrl, l.url)}`}`)
    if (option.blockedBy.length > 0) lines.push(`Blocked by: ${option.blockedBy.slice(0, l.items).map((id) => cutBytes(id, l.id)).join(', ')}${option.blockedBy.length > l.items ? `, and ${option.blockedBy.length - l.items} more` : ''}`)
    if (option.nearbyPrs !== undefined) lines.push(nearbyPrLines(option.nearbyPrs, l))
  }
  return lines.length === 0 ? ['Neighbors: none'] : ['Neighbors:', ...lines.map((line) => `- ${line}`)]
}

/** The states a thread may end in, with the command for each; a row with no issue (or a repo name too long to print) ends by posting a summary. */
export function exitContractLines(option: ActionTarget): string[] {
  const ref = parseIssueUrl(option.url, 'github-exact')
  if (ref === null || byteLength(ref.repo) > 80) {
    return ['Exit contract: this row has no issue. Post a summary of what you found or changed, then stop; the thread settles.']
  }
  const { repo, number } = ref
  const cmd = issueStatusCommand()
  return [
    'Exit contract (end the turn after one):',
    `- ready: ${cmd} ${repo} ${number} ready`,
    `- active: ${cmd} ${repo} ${number} active`,
    `- blocked: ${cmd} ${repo} ${number} blocked "<what blocks it>"`,
    `- deferred: ${cmd} --until <YYYY-MM-DD> ${repo} ${number} deferred`,
  ]
}

const fullLine = (t: HistoryThread, excerpt: string): string => `- ${cutBytes(t.threadId, THREAD_ID_BYTES)} "${cutToBytes(t.title, TITLE_CHARS, 100)}"${excerpt === '' ? '' : `: ${excerpt}`}`
const listedLine = (t: HistoryThread): string => `- ${cutBytes(t.threadId, THREAD_ID_BYTES)} "${cutToBytes(t.title, 60, 80)}"`

/**
 * History part. The three newest threads carry their final message (500 characters at most); up to
 * ten more are listed by id and title. `maxBytes` bounds the part: excerpts take two thirds of what
 * their headers leave, in equal shares, and listed entries drop from the end when the rest runs out.
 */
function renderHistory(input: History, maxBytes = Infinity): string {
  if (!Array.isArray(input)) return `History unavailable: ${cutBytes(input.unavailable, 120)}`
  const history = input
  if (history.length === 0) return 'History: no settled threads on this row or its neighbors.'
  const header = 'History (settled threads on this row or its neighbors, newest first):'
  const full = history.slice(0, FULL_ENTRIES)
  const listed = history.slice(FULL_ENTRIES, FULL_ENTRIES + LISTED_ENTRIES)
  const render = (chars: number, listedCount: number): string => {
    const shares = full.map((t) => (t.finalText === null ? '' : cut(t.finalText, chars)))
    const lines = [header, ...full.map((t, i) => fullLine(t, shares[i] ?? ''))]
    if (listedCount > 0) lines.push('Earlier:', ...listed.slice(0, listedCount).map(listedLine))
    return lines.join('\n')
  }
  if (maxBytes === Infinity) return render(EXCERPT_CHARS, listed.length)
  const withoutExcerpts = byteLength(render(0, 0))
  const share = Math.max(0, Math.floor(((maxBytes - withoutExcerpts) * 2) / 3 / full.length))
  // A cut excerpt never exceeds its byte share, and each excerpt is built under that cap.
  const excerpts = full.map((t) => (t.finalText === null ? '' : cutToBytes(t.finalText, EXCERPT_CHARS, share)))
  const lines = [header, ...full.map((t, i) => fullLine(t, excerpts[i] ?? ''))]
  let used = byteLength(lines.join('\n'))
  const earlier: string[] = []
  for (const t of listed) {
    const line = listedLine(t)
    const cost = byteLength(line) + 1 + (earlier.length === 0 ? byteLength('Earlier:') + 1 : 0)
    if (used + cost > maxBytes) break
    if (earlier.length === 0) lines.push('Earlier:')
    lines.push(line)
    earlier.push(line)
    used += cost
  }
  return lines.join('\n')
}

/**
 * BRIEF-6 (#535): what the bridge read of a repo's registry policy at launch. `merge` is `risk === 'low' && auto_merge`;
 * `decide` is always `guess` because a picker thread never asks mid-build (`Picker-started threads` in the user CLAUDE.md).
 */
export interface RepoPolicyLine {
  merge: boolean
  risk: string
  decide: 'guess'
  /** docketship#730: the story's labels that sit in the repo's `merge_hold.labels`. Non-empty forces `merge` false. */
  held?: string[]
  /** docketship#4108: the repo's `sandbox: container` choice. Absent: `none`. The `Policy:` line does not print it. */
  sandbox?: 'container'
}

/** The `Policy:` line of the bundle; `null` is a repo the registry does not list, which reads like master-policy's defaults (risk some, no merge). */
function policyLineText(policy: RepoPolicyLine | null): string {
  if (policy === null) return 'Policy: merge=false risk=some decide=guess (no registry entry for this repo)'
  return `Policy: merge=${policy.merge} risk=${cutBytes(policy.risk, 16)} decide=${policy.decide}${policy.held === undefined || policy.held.length === 0 ? '' : ` hold=${cutBytes(policy.held.join(','), 80)}`}`
}

/**
 * The context bundle: subject, intent, policy, neighbors, history, and (when `exit`) the exit contract.
 * `opts.policy` undefined means the bridge wired no policy reader, so no Policy line.
 */
export function renderBundle(option: ActionTarget, intent: Intent, history: History, opts: { exit: boolean; historyBytes?: number; tight?: boolean; policy?: RepoPolicyLine | null; autostart?: true }): string {
  const limits = opts.tight === true ? TIGHT : NORMAL
  const parts = [
    'Context',
    ...subjectLines(option, limits),
    `Intent: ${opts.autostart === true && intent === 'start' ? AUTOSTART_START_LINE : opts.autostart === true && intent === 'fix' ? AUTOSTART_FIX_LINE : intentLine()[intent]}`,
    ...(opts.policy === undefined ? [] : [policyLineText(opts.policy)]),
    ...(option.mergeVerdict === undefined ? [] : [`Merge: ${cutBytes(option.mergeVerdict, 140)}`]),
    ...neighborLines(option, limits),
    renderHistory(history, opts.historyBytes),
  ]
  if (opts.exit) parts.push(...exitContractLines(option))
  return parts.join('\n')
}

/** The longest prefix of `text` within `maxBytes`, cut on a code point boundary. */
function hardCut(text: string, maxBytes: number): string {
  let used = 0
  let out = ''
  for (const point of text) {
    used += byteLength(point)
    if (used > maxBytes) break
    out += point
  }
  return out
}

/**
 * The "Thread on this" first message: a one-line brief and the whole bundle, at most
 * THREAD_MESSAGE_BYTES. Every part but history renders first; history gets what is left.
 * Fields are byte-capped; when even the normal caps overflow, the tight caps apply, and
 * the last resort is a cut on a code point boundary, so the cap holds for any input.
 */
export function threadMessage(option: ActionTarget, history: History, overrides: readonly TemplateOverride[] = [], policy?: RepoPolicyLine | null, profile: ProviderProfile = FULL_PROFILE, record?: VariableRecorder): string {
  const type = option.kind ?? 'story'
  // BRIEF-2 (#104): the override layers that render for this row, so the cap loop below renders each one without a warning.
  const layers = usableLayers('thread', { type, bundle: '', workRules: '', contract: '', askEnd: '' }, overrides)
  // BRIEF-1 (#103): the brief line and the bundle render through src/templates/thread.md.
  // BRIEF-4: `core` (rules blank) is what the cap bounds; `full` adds the rules and contract.
  // docketship#1096: the brief line ends the turn the way the provider can — one question, or the questions parked in the issue.
  const rules = ruleVars(undefined, false, profile)
  const askEnd = profile.askTool
    ? 'then end the turn with one AskUserQuestion call holding those questions'
    : 'then write each open question as a bullet under `## Parked` in the issue body, add the `needs-decision` label, and end the turn'
  const core = (bundle: string): string => renderAction('thread', 'thread', { type, bundle, workRules: '', contract: '', askEnd }, layers, { record }).trimEnd()
  const full = (bundle: string): string => renderAction('thread', 'thread', { type, bundle, ...rules, askEnd }, layers, { record })
  let fallback = ''
  for (const tight of [false, true]) {
    const fixed = renderBundle(option, 'thread', [], { exit: true, tight, policy })
    if (!Array.isArray(history)) {
      const bundle = renderBundle(option, 'thread', history, { exit: true, tight, policy })
      if (byteLength(core(bundle)) <= THREAD_MESSAGE_BYTES) return full(bundle)
    } else if (byteLength(core(fixed)) <= THREAD_MESSAGE_BYTES) {
      const historyBytes = THREAD_MESSAGE_BYTES - byteLength(core(fixed)) + byteLength(renderHistory([]))
      const bundle = renderBundle(option, 'thread', history, { exit: true, historyBytes, tight, policy })
      return full(byteLength(core(bundle)) <= THREAD_MESSAGE_BYTES ? bundle : fixed)
    }
    fallback = fixed
  }
  return `${hardCut(core(fallback), THREAD_MESSAGE_BYTES)}\n\n${rules.workRules}\n\n${rules.contract}`
}
