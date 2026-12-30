// docketship#3795: which needs-you cards the hub serves. A card reaches the owner with a pick or a recommendation, and while the question it asks still holds. Pure.
import { cardQuestions, cardRecommendation, choicesPicked } from './card-contract.js'
import { mergeAskedNumbers } from './card-refs.js'
import { closedInText } from './needs-dedupe.js'
import type { Presentation, Row } from './model.js'

/** The needs whose card a thread can recommend on. The other needs are the owner's own gates (approve, activate, define, repro), carry no pick by design (reqts/no-invented-pick.md item 9), or have a pick of their own. */
const RECOMMENDABLE = new Set(['answer', 'review', 'done-claimed'])

/** A decision as far as the owner sees it: a pick, a recommendation (the card's or its brief's), or a `(Recommended)` option. */
function hasRecommendation(decision: NonNullable<Presentation['decision']>): boolean {
  if (decision.pick !== undefined) return true
  const rec = cardRecommendation(decision)
  return rec !== null || choicesPicked(cardQuestions(decision), rec)
}

/** The row fields the checks read; `Row` and `PageRow` both fit. */
type ServedRow = Pick<Row, 'key' | 'kind' | 'repo' | 'presentation' | 'state'>

/**
 * True for a needs-you card of an idle story in an autostart repo that the owner cannot act on yet: it has a decision, is not a task, asks for an answer, a review or a done-claim decision, and has no recommendation. Only an idle story qualifies because the
 * brief-rewrite pass (`pickBriefRewrites`) and the recommendation-write rule send exactly those to a thread; a PR, env or busy row has no such route, so hiding it would lose it.
 */
export function lacksRecommendation(row: Pick<ServedRow, 'kind' | 'repo' | 'presentation' | 'state'>, gated: (repo: string) => boolean): boolean {
  const decision = row.presentation.decision
  if (row.kind !== 'story' || row.state.kind !== 'idle') return false
  if (row.presentation.section !== 'needs-you' || decision === undefined || decision.task !== undefined) return false
  const facts = row.state.facts
  if (facts.kind !== 'needs-owner' || !RECOMMENDABLE.has(facts.need)) return false
  // The card is the hub's to hold back only when a thread can take it: a repo outside autostart has no thread to write the recommendation, and reqts/no-invented-pick.md item 6 keeps such a card on needs-you.
  return gated(row.repo) && !hasRecommendation(decision)
}

/** docketship#4363: the sibling rows of one `withServedNeeds` call, read once: the repos they name (lower case), per-repo rows by number, and the first live credential-403 card per repo. */
interface SiblingIndex {
  repos: ReadonlySet<string>
  byNumber: ReadonlyMap<string, ReadonlyMap<number, readonly ServedRow[]>>
  first403ByRepo: ReadonlyMap<string, string>
  firstAuthOutageKey: string | null
}

const numberOfKey = (key: string): number => Number(/#(\d+)$/.exec(key)?.[1] ?? NaN)

const CREDENTIAL_403_SOURCES = ['gh-token', 'docketship app', 'installation token', 'application token', 'token lookup'] as const
const AUTH_OUTAGE_MARKERS = ['could not authenticate', 'claude auth login', 'sign in to claude code'] as const

/** True when a Needs-you card reports a hub/app credential 403 outage. */
function isCredential403Card(row: ServedRow): boolean {
  if (row.presentation.staleFault?.id === 'hub-403') return true
  const text = `${row.presentation.label}\n${row.presentation.decision?.question ?? ''}\n${row.presentation.decision?.why ?? ''}`.toLowerCase()
  if (text.includes('credential does not reach') || text.includes('resource not accessible by integration')) return true
  return text.includes('403') && CREDENTIAL_403_SOURCES.some((src) => text.includes(src))
}

/** True when a Needs-you card reports a provider authentication outage (e.g. expired CLI auth). */
function isProviderAuthOutageCard(row: ServedRow): boolean {
  const errorText = row.state.kind === 'busy' && row.state.work.kind === 'ended' && row.state.work.ending.kind === 'errored'
    ? row.state.work.ending.error
    : ''
  const text = `${row.presentation.label}\n${row.presentation.decision?.question ?? ''}\n${errorText}`.toLowerCase()
  return AUTH_OUTAGE_MARKERS.some((marker) => text.includes(marker))
}

function keyOrder(a: string, b: string): number {
  const na = numberOfKey(a)
  const nb = numberOfKey(b)
  if (!Number.isNaN(na) && !Number.isNaN(nb) && na !== nb) return na - nb
  return a < b ? -1 : a > b ? 1 : 0
}

function indexSiblings(siblings: readonly ServedRow[], live?: ReadonlyMap<string, LiveCardState>): SiblingIndex {
  const repos = new Set<string>()
  const byNumber = new Map<string, Map<number, ServedRow[]>>()
  const first403ByRepo = new Map<string, string>()
  let firstAuthOutageKey: string | null = null
  for (const s of siblings) {
    const repo = s.repo.toLowerCase()
    repos.add(repo)
    const checked = live?.get(s.key)?.state
    const openNeed = s.presentation.section === 'needs-you' && (checked === undefined || checked === 'open')
    if (openNeed && isCredential403Card(s)) {
      const held = first403ByRepo.get(repo)
      if (held === undefined || keyOrder(s.key, held) < 0) first403ByRepo.set(repo, s.key)
    }
    if (openNeed && isProviderAuthOutageCard(s)) {
      if (firstAuthOutageKey === null || keyOrder(s.key, firstAuthOutageKey) < 0) firstAuthOutageKey = s.key
    }
    const n = numberOfKey(s.key)
    if (Number.isNaN(n)) continue
    let numbers = byNumber.get(repo)
    if (numbers === undefined) byNumber.set(repo, (numbers = new Map()))
    const held = numbers.get(n)
    if (held === undefined) numbers.set(n, [s])
    else held.push(s)
  }
  return { repos, byNumber, first403ByRepo, firstAuthOutageKey }
}

const URL_END = new Set([' ', '\t', '\n', '\r', ')', ']', '>', ',', "'", '"', '`'])

function leadingDigits(raw: string): number {
  let i = 0
  while (i < raw.length && raw[i]! >= '0' && raw[i]! <= '9') i += 1
  return i === 0 ? NaN : Number(raw.slice(0, i))
}

/** Extracts `owner/repo` + PR number from any `https://github.com/<owner>/<repo>/pull/<n>` URL in `text`. Pure, zero regex. */
function pullUrlsIn(text: string): Array<{ repo: string; number: number }> {
  const out: Array<{ repo: string; number: number }> = []
  const marker = 'https://github.com/'
  let at = text.indexOf(marker)
  while (at >= 0) {
    const start = at + marker.length
    let end = start
    while (end < text.length && !URL_END.has(text[end]!)) end += 1
    const parts = text.slice(start, end).split('/')
    if (parts.length >= 4 && parts[2] === 'pull') {
      const n = leadingDigits(parts[3]!)
      if (parts[0] !== '' && parts[1] !== '' && Number.isInteger(n) && n > 0) out.push({ repo: `${parts[0]}/${parts[1]}`, number: n })
    }
    at = text.indexOf(marker, end)
  }
  return out
}

function linkedPrRefs(row: ServedRow): Array<{ repo: string; number: number }> {
  const texts: string[] = []
  if (row.presentation.decision !== undefined) texts.push(row.presentation.decision.question, row.presentation.decision.why)
  if (row.state.kind === 'busy' && row.state.work.kind === 'ended' && row.state.work.ending.kind === 'waiting-on') {
    if (row.state.work.ending.context !== undefined) texts.push(row.state.work.ending.context)
    if (row.state.work.ending.steps !== undefined) texts.push(...row.state.work.ending.steps.links)
  }
  const seen = new Set<string>()
  const out: Array<{ repo: string; number: number }> = []
  for (const text of texts) {
    for (const ref of pullUrlsIn(text)) {
      const key = `${ref.repo.toLowerCase()}#${ref.number}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push(ref)
    }
  }
  return out
}

/** The reason a card's question no longer holds, or null when it still does. `siblings` is every row the hub derived (hidden ones included; a hidden row is not open). */
function staleReason(row: ServedRow, siblings: SiblingIndex, live?: ReadonlyMap<string, LiveCardState>): string | null {
  const decision = row.presentation.decision
  if (decision === undefined) return null
  if (closedInText(decision.question)) return 'its question is closed in its own text'
  if (row.kind === 'pr' && row.state.facts.kind === 'needs-review') {
    const blocker = row.state.facts.holds.find((h) => h.startsWith('blocked by '))
    if (blocker !== undefined) return blocker
  }
  const own = numberOfKey(row.key)
  const repo = row.repo.toLowerCase()
  if (isProviderAuthOutageCard(row) && siblings.firstAuthOutageKey !== null && siblings.firstAuthOutageKey !== row.key) {
    return `same provider auth outage already shown on ${refOf(siblings.firstAuthOutageKey)}`
  }
  if (isCredential403Card(row)) {
    const first = siblings.first403ByRepo.get(repo)
    if (first !== undefined && first !== row.key) return `same repo 403 outage already shown on ${refOf(first)}`
  }
  if (/\bmerge\b/i.test(decision.question)) {
    for (const linked of linkedPrRefs(row)) {
      const linkedRepo = linked.repo.toLowerCase()
      if (linkedRepo === repo && linked.number === own) continue
      const linkedRows = siblings.byNumber.get(linkedRepo)?.get(linked.number) ?? []
      const ownCard = linkedRows.find((s) => {
        if (!s.key.startsWith('pr:') || s.presentation.section !== 'needs-you') return false
        const checked = live?.get(s.key)?.state
        return checked === undefined || checked === 'open'
      })
      if (ownCard !== undefined) {
        return linkedRepo === repo ? `PR #${linked.number} already has its own card in Needs you` : `PR ${linked.repo}#${linked.number} already has its own card in Needs you`
      }
    }
  }
  if (!siblings.repos.has(repo)) return null
  const open = siblings.byNumber.get(repo)
  // Only a ref the question asks to merge can end the question. A merged PR named as evidence, or a PR that is red until the owner answers, leaves it open.
  for (const n of new Set(mergeAskedNumbers(decision.question))) {
    if (n === own) continue
    const rows = open?.get(n) ?? []
    const red = rows.find((s) => s.key.startsWith('pr:') && /^Red\b/.test(s.presentation.label))
    if (red !== undefined) return `its question names PR #${n}, which now reads Red`
    // A closed story that still has a row is context or the subject of an approval (docketship#3875 asks the owner to approve three merged changes), so only a number with no row at all drops the card.
    if (rows.length === 0) return `its question names #${n}, which has no open row`
    const ownCard = rows.find((s) => {
      if (!s.key.startsWith('pr:') || s.presentation.section !== 'needs-you') return false
      const checked = live?.get(s.key)?.state
      return checked === undefined || checked === 'open'
    })
    if (ownCard !== undefined) {
      const mutual = row.key.startsWith('pr:') && ownCard.presentation.decision !== undefined && mergeAskedNumbers(ownCard.presentation.decision.question).includes(own)
      if (!mutual || own > n) return `PR #${n} already has its own card in Needs you`
    }
  }
  return null
}

const OPEN_OPS = ['open-pr', 'open', 'open-issue'] as const

/** The card moved to `waiting` (or `done`) with the reason as its label; it drops its need and card and keeps its other actions. */
function leave(p: Presentation, label: string, section: 'waiting' | 'done' = 'waiting', cleared?: Presentation['cleared']): Presentation {
  const { need: _need, decision: _decision, ...rest } = p
  const primary = OPEN_OPS.find((op) => p.actions.some((a) => a.op === op && a.disabled === undefined))
  const { primary: _primary, ...bare } = rest
  return { ...bare, ...(primary === undefined ? {} : { primary }), section, label, ...(cleared === undefined ? {} : { cleared }) }
}

/** docketship#4067: what the hub read from GitHub for one card's issue or PR, and when. */
export interface LiveCardState {
  state: 'open' | 'closed' | 'merged'
  checkedAt: string
}

/** `#1730` for the key `story:o/r#1730`. */
export const refOf = (key: string): string => key.slice(key.lastIndexOf('#'))

/** The reason a card's subject is gone, or null while it is open: the row's own facts read closed (an issue closed with no review item left), or GitHub reported it closed or merged. */
function goneReason(row: ServedRow, live: LiveCardState | undefined): string | null {
  // docketship#4481: the deploy-wait card of a closed story is the one card that story still has; the deploy is the owner's step whatever state the issue is in.
  if (row.presentation.decision?.deployWait !== undefined) return null
  const facts = row.state.facts
  // docketship#4512: the card of a closed story whose post-merge run escalated asks its parked question; the issue is closed on GitHub and the card stays.
  if (facts.kind === 'needs-owner' && facts.onClosed === true) return null
  if (facts.kind === 'closed' && !('reviewItems' in facts && facts.reviewItems.length > 0)) return 'Closed on GitHub'
  if (live === undefined || live.state === 'open') return null
  return live.state === 'merged' ? 'Merged on GitHub' : 'Closed on GitHub'
}

/**
 * The rows the hub serves: a needs-you card that asks to merge a PR now Red or a number with no row at all, or whose question is closed, leaves needs-you for `waiting` with the reason as its label.
 * A card with no pick and no recommendation stays: the rewrite pass and the recommendation-write rule still start a thread to write one, but a card those rules never reach (a spent budget, a full slot cap) stayed hidden for up to 60 days.
 * `siblings` is every row of the derive, so a row listed alone (`only`) reads the same siblings. A row that stays is returned as it came.
 */
export function withServedNeeds<T extends ServedRow>(rows: readonly T[], siblings: readonly ServedRow[], live?: ReadonlyMap<string, LiveCardState>): T[] {
  // docketship#4363: the sibling index is built when the first card that is not gone asks for it, and once for the call; it was built per card, so a recompute cost cards x rows.
  let index: SiblingIndex | undefined
  const siblingIndex = (): SiblingIndex => (index ??= indexSiblings(siblings, live))
  return rows.map((row) => {
    if (row.presentation.section !== 'needs-you' || row.presentation.decision === undefined) return row
    const checked = live?.get(row.key)
    const gone = goneReason(row, checked)
    if (gone !== null) return { ...row, presentation: leave(row.presentation, gone, 'done', { kind: gone.startsWith('Merged') ? 'merged' : 'closed', ref: refOf(row.key), text: gone.startsWith('Merged') ? 'the PRs merged on GitHub' : 'the issues closed on GitHub' }) }
    const served = servedRow(row, siblingIndex, live)
    return checked === undefined || served.presentation.section !== 'needs-you' ? served : { ...served, checkedAt: checked.checkedAt }
  })
}

function servedRow<T extends ServedRow>(row: T, siblings: () => SiblingIndex, live?: ReadonlyMap<string, LiveCardState>): T {
  {
    if (row.presentation.decision === undefined) return row
    const stale = staleReason(row, siblings(), live)
    if (stale !== null) return { ...row, presentation: leave(row.presentation, `Waiting: ${stale}`) }
    return row
  }
}
