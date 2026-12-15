// The Needs you card as an Eisenhower matrix (the owner, 2026-11-11): what to do now, what is quick, what is deep, and what waits on someone else.
// Pure: the page hands in the hub's needs-you rows and how many open stories each issue holds up.
// Hands-on (the owner, 2026-11-25): a card whose step the owner takes away from the page, then reports back, has its own bucket.
// Quick vs deep (the owner, 2026-11-13): quick is a decision the owner settles from the card in under about 2 minutes; deep is infrastructure, design, security, a large or red PR, or a command to run.
import type { AttentionRow } from './attention.js'
import { withPrsAfterStories } from './needs-links.js'

export type NeedsBucket = 'now' | 'quick' | 'deep' | 'hands-on' | 'others'

/** A label that names an outside reviewer: the row waits on them, not on the owner. */
const OTHERS = /domain-reviewed|djcurran|kiya|MechE|staugs/i
/** A yes, a close or a confirm. */
const QUICK_LABEL = /^Merge PR|epic verification|^Asked:|Settled/i
const QUICK_NEEDS = new Set(['approve', 'verify', 'close'])
const QUICK_OPS = new Set(['close', 'close-pr', 'dismiss', 'release', 'approve', 'mark-reviewed'])
/** Work that runs or changes infrastructure, production state or an account (read on the label, the question and the brief's first sentence). */
const INFRA = /pulumi|\baws\b|terraform|\bdns\b|nameserver|route ?53|migration|\bcodebuild\b|cloudformation|\biam\b|ruleset|security group|key pair|\bs3\b|bucket|tailnet|tailscale|\bprod(uction)? (stack|infrastructure|database|db)\b|npm (publish|token)|\bcredentials?\b|\bsecrets?\b|\brotate\b|oauth/i
const SECURITY = /\bsecurity\b|password/i
const DESIGN = /architecture|architectural|design (choice|decision|question|loop)s?|design and stack|stack choices?|cutover/i
/** A label addressed to the owner ("<Full Name>: run ...") that asks them to run something by hand. */
const RUN_ASK = /^(?:[A-Z][a-z]+ [A-Z][a-z]+|the owner):\s*(?:[Rr]un|[Aa]pply|[Pp]aste|[Ee]xecute)\b/
/** A card whose text says who runs a command and then lists it ("To post it, Alex runs:" before a `gh` line). Claude's own runs are not an ask to the owner (docketship#41). */
const OWNER_RUNS = /\b(?:[Tt]he owner|(?!Claude\b)[A-Z][a-z]+) (?:runs|must run|should run|needs to run):\s*(?:cd|gh|git|pnpm|npm|node|aws|pulumi|curl|docker|sudo|brew|launchctl|\$|\/)/
/** docketship#229: a card whose text says Claude cannot take the steps it lists ("Claude cannot take these two steps: a live token and ..."). The owner takes them away from the page. */
const OWNER_STEPS = /\bClaude (?:cannot|can't|can not) (?:take|run|do|make) (?:these|this|the|those)\b[^\n.:]{0,40}\bsteps?\b/i
/** The owner, 2026-11-25: classes whose step the owner takes away from the page (paste a secret, plug something in, restart a service, fix the network) and then reports back. */
const HANDS_ON_TAGS = new Set(['secret', 'physical-action', 'service-restart', 'network-outage'])
/** A PR is small when it touches at most 8 files and 300 changed lines. */
const SMALL_FILES = 8
const SMALL_LINES = 300
const TEST_FILE = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.[a-z]+$/i

const refOf = (key: string | undefined): string => (key ?? '').replace(/^[a-z]+:/, '').toLowerCase()

interface RowFacts {
  kind?: string
  holds?: string[]
}

/** What the rules read from a row, computed once. */
interface Signals {
  label: string
  /** The label, the card's question and the brief's first sentence: where the kind of work shows. */
  text: string
  held: number
  holdKinds: string[]
  heldInfra: string[]
  ci: string | null
  files: number | null
  lines: number | null
  questions: number
  hasRun: boolean
  /** The card is a "Do: <step>" task with one Done button. */
  hasTask: boolean
  /** The card's class tag (`secret`, `spend`), or null. */
  tag: string | null
  hasRecommendation: boolean
  isPr: boolean
}

/** How many open stories the row holds up: a story by its blocked-by links; a PR by the stories it closes, plus what those hold up. */
function heldBy(row: AttentionRow, blocks: Readonly<Record<string, number>>): number {
  // A PR whose closing stories are all closed holds up nothing.
  if (row.kind === 'pr' && (row.state as { facts?: { kind?: string } } | undefined)?.facts?.kind === 'closing-closed') return 0
  if (row.kind === 'pr') return (row.closes ?? []).reduce((n, c) => n + 1 + (blocks[refOf(typeof c === 'string' ? c : c.ref)] ?? 0), 0)
  if (row.kind === 'story') return blocks[refOf(row.key)] ?? 0
  return 0
}

function signalsOf(row: AttentionRow, blocks: Readonly<Record<string, number>>): Signals {
  const label = row.presentation.label ?? ''
  const d = row.presentation.decision
  const f = d?.facts
  const rowFacts: RowFacts = (row.state as { facts?: RowFacts } | undefined)?.facts ?? {}
  const holdKinds = rowFacts.holds ?? []
  const heldFiles = (f?.heldFiles ?? []).map((h) => h.path)
  // A held file counts as infrastructure unless it is a test; a hold known only by its glob (no file list) counts.
  const infraFiles = heldFiles.filter((p) => p.startsWith('infra/') && !TEST_FILE.test(p))
  const infraGlobOnly = heldFiles.length === 0 && (holdKinds.some((h) => h.includes('infra/**')) || label.includes('infra/**'))
  const lines = f !== undefined && f.size.added !== null && f.size.removed !== null ? f.size.added + f.size.removed : null
  return {
    label,
    text: [label, d?.question ?? '', d?.brief?.what ?? ''].join('\n'),
    held: heldBy(row, blocks),
    holdKinds,
    heldInfra: infraGlobOnly ? ['infra/**'] : infraFiles,
    ci: f?.ci.state ?? null,
    files: f?.size.files ?? null,
    lines,
    questions: d?.questions?.length ?? 0,
    hasRun: d?.run !== undefined || d?.ownerRun !== undefined,
    hasTask: d?.task !== undefined,
    tag: d?.tag ?? null,
    hasRecommendation: (d?.brief?.recommendation ?? '').trim() !== '' || (d?.recommendation ?? '').trim() !== '',
    isPr: row.kind === 'pr',
  }
}

const isSmall = (s: Signals): boolean => s.files !== null && s.lines !== null && s.files <= SMALL_FILES && s.lines <= SMALL_LINES

const named = (m: RegExpExecArray | null, what: string): string | null => (m === null ? null : `${what} (names "${m[0].toLowerCase()}")`)

interface Rule {
  id: string
  bucket: NeedsBucket
  /** The reason when the rule matches, or null when it does not. */
  match(row: AttentionRow, s: Signals): string | null
}

/** The rules in order; the first match decides. Deep rules sit before quick ones so a quick sign never hides infrastructure or a design call. */
export const NEEDS_RULES: readonly Rule[] = [
  // docketship#4075 (reqts/lessons.md § Where a Promote row sits): the owner decides a Promote row from the card. It goes first, so a lesson whose title names infrastructure or a reviewer stays quick.
  { id: 'lesson-promote', bucket: 'quick', match: (r) => (r.presentation.need === 'promote' ? 'promote or retire a lesson from the card' : null) },
  { id: 'outside-reviewer', bucket: 'others', match: (_r, s) => (OTHERS.test(s.label) ? 'waits on an outside reviewer named in the label' : null) },
  {
    id: 'hands-on',
    bucket: 'hands-on',
    match: (_r, s) => (s.hasTask ? 'a step only the owner can do, then report back' : s.hasRun || RUN_ASK.test(s.label) || OWNER_RUNS.test(s.text) ? 'asks the owner to run a command by hand' : OWNER_STEPS.test(s.text) ? 'names steps Claude cannot take, so the owner takes them and reports back' : s.tag !== null && HANDS_ON_TAGS.has(s.tag) ? `${s.tag} is a step the owner takes outside the page` : null),
  },
  { id: 'tagged-high', bucket: 'now', match: (_r, s) => (/^HIGH:/i.test(s.label) ? 'the thread tagged it HIGH' : null) },
  { id: 'holds-up-stories', bucket: 'now', match: (_r, s) => (s.held >= 2 ? `holds up ${s.held} open stories` : null) },
  { id: 'infra-held-path', bucket: 'deep', match: (_r, s) => (s.heldInfra.length > 0 ? `a merge hold on ${s.heldInfra[0]}${s.heldInfra.length > 1 ? ` and ${s.heldInfra.length - 1} more` : ''}` : null) },
  { id: 'infra-work', bucket: 'deep', match: (_r, s) => named(INFRA.exec(s.text), 'runs or changes infrastructure or an account') },
  { id: 'security', bucket: 'deep', match: (_r, s) => named(SECURITY.exec(s.text) ?? SECURITY.exec(s.holdKinds.join(' ')), 'a security change') },
  { id: 'design-choice', bucket: 'deep', match: (_r, s) => named(DESIGN.exec(s.text), 'an architecture or design choice') },
  { id: 'many-questions', bucket: 'deep', match: (_r, s) => (s.questions >= 3 ? `${s.questions} questions to answer` : null) },
  { id: 'pr-not-green', bucket: 'deep', match: (_r, s) => (s.isPr && s.ci !== null && s.ci !== 'success' ? `CI at the head is ${s.ci}, so the PR needs diagnosis` : null) },
  { id: 'pr-large', bucket: 'deep', match: (_r, s) => (s.isPr && s.files !== null && s.lines !== null && !isSmall(s) ? `a large diff (${s.files} files, ${s.lines} changed lines)` : null) },
  { id: 'pr-green-small', bucket: 'quick', match: (_r, s) => (s.isPr && s.ci === 'success' && isSmall(s) ? `CI green and a small diff (${s.files} files, ${s.lines} changed lines)` : null) },
  {
    id: 'close-or-settle',
    bucket: 'quick',
    match: (r, s) => (QUICK_NEEDS.has(r.presentation.need ?? '') || QUICK_OPS.has(r.presentation.primary ?? '') || (!s.isPr && r.presentation.primary === 'settle') || QUICK_LABEL.test(s.label) ? 'a yes, a close or a confirm' : null),
  },
  { id: 'recommended-answer', bucket: 'quick', match: (_r, s) => (s.hasRecommendation && s.questions <= 1 ? 'one question with a recommendation to accept or change' : null) },
  { id: 'no-brief', bucket: 'deep', match: () => 'no brief or recommendation on the card; the thread has to be read' },
]

export interface NeedsVerdict {
  bucket: NeedsBucket
  rule: string
  /** One line the card shows on hover. */
  bucketReason: string
}

/** The bucket a row lands in and the rule that put it there. */
export function needsVerdict(row: AttentionRow, blocks: Readonly<Record<string, number>>): NeedsVerdict {
  const s = signalsOf(row, blocks)
  for (const rule of NEEDS_RULES) {
    const reason = rule.match(row, s)
    if (reason !== null) return { bucket: rule.bucket, rule: rule.id, bucketReason: reason }
  }
  return { bucket: 'deep', rule: 'no-brief', bucketReason: 'no rule matched' }
}

/** Urgent: holds up 2 or more open stories, or the thread tagged it HIGH. */
export function needsBucket(row: AttentionRow, blocks: Readonly<Record<string, number>>): NeedsBucket {
  return needsVerdict(row, blocks).bucket
}

/** Open stories each ref holds up, from the order views' blocked-by lists. */
export function blocksFromOrders(stories: Iterable<{ blockedBy: readonly string[] }>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const story of stories) for (const ref of story.blockedBy) out[ref.toLowerCase()] = (out[ref.toLowerCase()] ?? 0) + 1
  return out
}

const BUCKET_ORDER: NeedsBucket[] = ['now', 'quick', 'deep', 'hands-on', 'others']

/** The review queue: do now, quick, deep, then not yours; within a bucket, what holds up the most first, then the oldest. `fix` rows (red PRs and red environments, which automation is already fixing) follow every other row, so each still shows its card and its Discuss in T3 button (docketship#3331). */
export function reviewQueue(rows: readonly AttentionRow[], blocks: Readonly<Record<string, number>>): Array<{ row: AttentionRow; bucket: NeedsBucket; held: number; bucketReason: string }> {
  const when = (r: AttentionRow): string => r.updatedAt ?? r.filedAt ?? '9'
  const fixLast = (r: AttentionRow): number => (r.presentation.need === 'fix' ? 1 : 0)
  // docketship#56: a PR card follows the card of the story it closes, so the owner settles the two in one place.
  return withPrsAfterStories(rows
    .map((row) => ({ row, ...needsVerdict(row, blocks), held: heldBy(row, blocks) }))
    .sort((a, b) => fixLast(a.row) - fixLast(b.row) || BUCKET_ORDER.indexOf(a.bucket) - BUCKET_ORDER.indexOf(b.bucket) || b.held - a.held || when(a.row).localeCompare(when(b.row))))
}
