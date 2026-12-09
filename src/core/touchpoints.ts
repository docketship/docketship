// docketship#3836: the points where an approved story waits on a person, counted by class. A class comes from a row's `presentation` (section, need, label) and nothing else, so the count is
// derived from what the page shows. `brief-defect` is the one class with no row behind it: no automation record of that kind exists yet, so its count is always 0.
import { rootBlockers, type ChainRow, type RootBlocker } from '../../packages/core/src/root-blocker.ts'
import type { IssueRef, RowState } from './model.ts'
import { OWNER_ONLY_DEFAULT, ownerOnlyMatch } from './answer-pass.ts'
import { ownerName } from './owner.ts'
import { fixCapSpent } from './red-card.ts'

const TOUCHPOINT_CLASSES = [
  'answer:not-owner-only', 'fix-exhausted', 'fix:other', 'brief-defect', 'review', 'approve', 'hold:owner', 'hold:untrusted-author', 'external-reviewer', 'root-blocker',
] as const

/** A class is one of the fixed names or `owner-only:<class>` (the class tag the question carries: `spend`, `irreversible`, `unspecified` when it names none). */
type TouchpointClass = (typeof TOUCHPOINT_CLASSES)[number] | `owner-only:${string}`

/** The slice of a page row the classifier reads. */
export interface TouchpointRow {
  key: string
  kind: string
  labels: readonly string[]
  /** `owner/repo#N` of each issue a PR row closes. */
  closes: readonly string[]
  /** docketship#3879: the row's `blocked_by` edges, state, and last change; absent on a row that cannot be walked (the root-blocker walk skips it). */
  blockedBy?: readonly IssueRef[] | undefined
  state?: RowState | undefined
  filedAt?: string | null | undefined
  updatedAt?: string | null | undefined
  /** docketship#3865: the page row's Fix note (`classifyFixNote`, src/core/red-card.ts); absent or null when the row has none. */
  fixNote?: string | null | undefined
  presentation: { section: string; need?: string | undefined; label: string; decision?: { tag?: string | undefined } | undefined }
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The page prefixes a thread's open question with `Asking: `; the classifier reads the label under it. */
const stripAsking = (label: string): string => label.replace(/^Asking:\s*/i, '')

/** The owner's full name and its first word: the page writes `<First>-only:` for an owner whose name has two words. */
const ownerNames = (): string[] => {
  const full = ownerName().trim()
  const first = full.split(/\s+/)[0] ?? full
  return [...new Set([full, first])].filter((name) => name !== '')
}

/** The class of an owner-only answer card: the first word after `Owner-only:` (or the owner's name, with or without `-only`), else the decision's tag, else `unspecified`. Null when the label opens with no owner prefix. */
const ownerOnlyClass = (row: TouchpointRow): string | null => {
  const names = ['owner-only', ...ownerNames().map(escapeRegExp)].join('|')
  const found = new RegExp(`^(?:${names}(?:-only)?)\\s*:\\s*(\\S*)`, 'i').exec(stripAsking(row.presentation.label))
  if (found === null) return null
  const word = (found[1] ?? '').replace(/[.,:;]+$/, '').toLowerCase()
  return word !== '' ? word : (row.presentation.decision?.tag ?? 'unspecified')
}

/** A wait whose label names no person: `present.ts` writes `Waiting on checks: ...` for a thread that ended on a checks wait. */
const waitsOnChecks = (label: string): boolean => /^waiting on checks\b/i.test(label)

/**
 * docketship#3865: a red PR row is `fix-exhausted` when its label says the PR is red and its Fix note says no Fix is left; a red row whose Fix never started, or has a note of another class, is not.
 * docketship#4320: any red label counts (`Red: <reasons>`, `Red since the merge ask: ...`, `Red, Fix waits on <owner>: ...`), so a held or stale-status row with a spent Fix is not `fix:other`.
 */
const redFixExhausted = (row: TouchpointRow): boolean => row.presentation.need === 'fix' && /^Red\b/.test(row.presentation.label) && fixCapSpent(row.fixNote)

/** docketship#4321: the holds `mergeHoldListHolds` (src/core/facts.ts) writes from the repo's `merge_hold` lists: a path glob, a hold pattern, a closing story's label. The owner set each one in policy. */
const MERGE_HOLD_LIST = /^(?:touches |hold: |story label )/

/**
 * docketship#4321: the owner class of an idle review row that a policy floor holds, or null. A `done-claimed` story that `closeHold` (src/core/facts.ts) keeps open waits on an unaccepted
 * `owner:` Done-when item (`owner-only:owner-done-when`) or on another hold the owner set (`hold:owner`); a PR row whose every hold is a `merge_hold` list hold waits on the owner's merge
 * (`hold:owner`). A PR that also holds `file list truncated` or an AI review stays `review`: the product, not the owner, holds it.
 */
function ownerHeldReview(row: TouchpointRow): TouchpointClass | null {
  if (row.state?.kind !== 'idle') return null
  const facts = row.state.facts
  if (facts.kind === 'needs-owner' && facts.need === 'done-claimed' && facts.autoClose !== true) {
    return /has an unaccepted owner: Done-when item/.test(facts.detail) ? 'owner-only:owner-done-when' : 'hold:owner'
  }
  if (facts.kind === 'needs-review' && facts.holds.length > 0 && facts.holds.every((hold) => MERGE_HOLD_LIST.test(hold))) return 'hold:owner'
  return null
}

/** The class of one row, or null when the row is no point where a person is waited on. */
function touchpointClassOf(row: TouchpointRow): TouchpointClass | null {
  const { section, need, label } = row.presentation
  if (need === 'answer') {
    const owner = ownerOnlyClass(row)
    if (owner !== null) return `owner-only:${owner}`
    // reqts/answer-pass-reads-tag.md: a card whose decision carries a class tag on the owner-only list is the owner's whatever its label says; the answer pass leaves it with the owner by the same tag.
    const tag = row.presentation.decision?.tag
    if (tag !== undefined && OWNER_ONLY_DEFAULT.includes(tag)) return `owner-only:${tag}`
    // docketship#3863: the card's why line (`ownerClassWhy`, src/core/decision.ts) reads the question's text through `ownerOnlyMatch`; the count reads it the same way, so a card that says "falls under the owner-only class" never counts as not owner-only.
    const text = ownerOnlyMatch(stripAsking(label), OWNER_ONLY_DEFAULT)
    return text !== null ? `owner-only:${text}` : 'answer:not-owner-only'
  }
  if (need === 'fix') return redFixExhausted(row) ? 'fix-exhausted' : 'fix:other'
  if (need === 'review') return ownerHeldReview(row) ?? 'review'
  if (need === 'approve') return 'approve'
  if (need !== undefined) return null
  if (section === 'held') {
    if (label.startsWith('Held: filed by')) return 'hold:untrusted-author'
    if (waitsOnChecks(label)) return null
    if (label.startsWith('Waiting on ')) return label.toLowerCase().includes(ownerName().toLowerCase()) ? 'hold:owner' : 'external-reviewer'
    // `Held: on-hold label` is the owner's hold; any other `Held: <text>` is a thread's marker text (a person, a support case, a date), written by the thread, not placed by the owner.
    if (label.startsWith('Held: ') && label !== 'Held: on-hold label') return 'external-reviewer'
    return 'hold:owner'
  }
  if (section === 'waiting' && label.startsWith('Waiting on ') && !waitsOnChecks(label) && !label.toLowerCase().includes(ownerName().toLowerCase())) return 'external-reviewer'
  return null
}

export interface TouchpointCounts {
  /** Open rows per class; a class with none is absent (`brief-defect` aside, which is always listed). */
  classes: Record<string, number>
  total: number
  /** docketship#3879: the stalled roots counted under `root-blocker`, each with the count of rows it holds. */
  rootBlockers: RootBlocker[]
}

/**
 * Counts open rows by class per repo (lowercase `owner/repo` keys). A row counts when its story carried `approved` or started under autostart: a story row with the `approved` label or an autostart
 * launch, and a PR row that closes such a story or has an autostart launch of its own.
 * @param repoOf the row's repo, lowercase.
 */
export function touchpointCounts(rows: ReadonlyArray<TouchpointRow & { repo: string }>, autostarted: ReadonlySet<string>, now?: Date): Record<string, TouchpointCounts> {
  const chain = now === undefined ? [] : rows.flatMap((row): ChainRow[] => row.blockedBy === undefined ? [] : [{
    key: row.key, kind: row.kind, blockedBy: row.blockedBy, state: row.state,
    fixExhausted: redFixExhausted(row),
    since: row.kind === 'pr' ? row.filedAt ?? null : row.updatedAt ?? row.filedAt ?? null,
  }])
  const found = now === undefined ? { roots: [], rootOf: {} } : rootBlockers(chain, now)
  const counted = new Set([...found.roots.map((r) => r.key), ...found.roots.flatMap((r) => r.held)])
  const eligibleStories = new Set<string>()
  for (const row of rows) {
    if (row.kind === 'story' && (row.labels.includes('approved') || autostarted.has(row.key.toLowerCase()))) eligibleStories.add(row.key.toLowerCase())
  }
  const byRepo: Record<string, TouchpointCounts> = {}
  for (const row of rows) {
    const eligible = row.kind === 'story' ? eligibleStories.has(row.key.toLowerCase()) : row.kind === 'pr' && (autostarted.has(row.key.toLowerCase()) || row.closes.some((ref) => eligibleStories.has(`story:${ref.toLowerCase()}`)))
    if (!eligible || counted.has(row.key)) continue
    const cls = touchpointClassOf(row)
    if (cls === null) continue
    const repo = row.repo.toLowerCase()
    const counts = (byRepo[repo] ??= { classes: { 'brief-defect': 0 }, total: 0, rootBlockers: [] })
    counts.classes[cls] = (counts.classes[cls] ?? 0) + 1
    counts.total += 1
  }
  // docketship#3879: a stalled root counts once under `root-blocker`, in its own repo; the rows it holds, and the root's own class, are left out above.
  const repoOf = new Map(rows.map((row) => [row.key, row.repo.toLowerCase()]))
  for (const root of found.roots) {
    const repo = repoOf.get(root.key)
    if (repo === undefined) continue
    const counts = (byRepo[repo] ??= { classes: { 'brief-defect': 0 }, total: 0, rootBlockers: [] })
    counts.classes['root-blocker'] = (counts.classes['root-blocker'] ?? 0) + 1
    counts.total += 1
    counts.rootBlockers.push(root)
  }
  return byRepo
}

/**
 * The classes that need a self-heal story: three or more open rows in one repo, outside `owner-only:*` and the classes a person chose or
 * owns. `hold:owner` rows are holds the owner placed, and `external-reviewer` rows wait on a named reviewer; no code change clears either.
 */
const SELF_HEAL_MIN_ROWS = 3
const NO_SELF_HEAL: ReadonlySet<string> = new Set(['approve', 'hold:owner', 'external-reviewer', 'root-blocker'])
export const selfHealDue = (counts: TouchpointCounts): string[] =>
  Object.entries(counts.classes).filter(([cls, n]) => n >= SELF_HEAL_MIN_ROWS && !cls.startsWith('owner-only:') && !NO_SELF_HEAL.has(cls)).map(([cls]) => cls).sort()
