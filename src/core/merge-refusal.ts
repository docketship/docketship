// docketship#4067: a merge refusal the hub recorded at a head sha, the plain words for its cause, and the check for whether the cause still holds. The raw refusal is
// a runner's error (`Command failed: gh pr merge ...`), which a card never shows; the card gets the plain cause, and a cleared refusal moves to its History. Pure.
import type { AutomationRecord, SubjectKey } from './model.js'
import { isChecksFailing } from './merge-spent.js'

/** The rule of the record the hub writes when a refusal's cause cleared. Its key is the head sha, its thread id the PR row, its value the JSON {@link ClearedValue}. */
export const MERGE_CLEARED_RULE = 'heal:merge-cause-cleared'

type RefusalCode = 'auto-merge-off' | 'other'

/** The cause of a refusal: its code and a clause of plain words ("auto-merge is off for the repo"). */
export interface RefusalCause {
  code: RefusalCode
  plain: string
}

const AUTO_MERGE_OFF = /Auto merge is not allowed for this repository/i

export function refusalCause(text: string): RefusalCause {
  if (AUTO_MERGE_OFF.test(text)) return { code: 'auto-merge-off', plain: 'auto-merge is off for the repo' }
  return { code: 'other', plain: 'GitHub refused the merge' }
}

/** The words of a refusal a card or a label may show: a runner's error (`Command failed: ...`) becomes its plain cause; a reason the hub wrote itself (`#7 has checks failing`) stays. */
export const plainRefusal = (text: string): string => (/^\s*Command failed\b/i.test(text) ? refusalCause(text).plain : text.trim())

/** The text of a hold the hub wrote for a refusal (`merge refused: <reason>`); null for any other hold. */
export const refusalOfHold = (hold: string): string | null => /^merge refused:\s*/i.exec(hold) === null ? null : hold.replace(/^merge refused:\s*/i, '')

/** What a clear record's value holds: the raw refusal and when it was recorded. */
interface ClearedValue {
  refusal: string
  refusedAt: string
}

export const clearedValueOf = (refusal: string, refusedAt: string): string => JSON.stringify({ refusal, refusedAt } satisfies ClearedValue)

function readCleared(record: AutomationRecord): ClearedValue | null {
  try {
    const value = JSON.parse(record.value ?? '') as Partial<ClearedValue>
    return typeof value.refusal === 'string' && typeof value.refusedAt === 'string' ? { refusal: value.refusal, refusedAt: value.refusedAt } : null
  } catch {
    return null
  }
}

const day = (iso: string): string => iso.slice(5, 10)

/** One line of a card's History for a refusal whose cause cleared: `11-06: merge refused, auto-merge was off for the repo. Cause cleared 11-23: ...`. */
export function refusalHistory(record: AutomationRecord): string {
  const cleared = readCleared(record)
  const cause = cleared === null ? refusalCause('') : refusalCause(cleared.refusal)
  const was = cause.code === 'auto-merge-off' ? 'auto-merge was off for the repo' : cause.plain
  const now = cause.code === 'auto-merge-off' ? 'the repo now allows auto-merge, so the merge is offered again' : 'the merge is offered again'
  return `${cleared === null ? day(record.at) : day(cleared.refusedAt)}: merge refused, ${was}. Cause cleared ${day(record.at)}: ${now}.`
}

/** What the hub can read about the world a refusal's cause lives in. `autoMergeAllowed` is the repo's `autoMergeAllowed`; null when the read failed. */
interface MergeRefusalProbes {
  autoMergeAllowed(repo: string): boolean | null
}

export interface MergeRefusalClearInput {
  prs: ReadonlyArray<{ key: SubjectKey; repo: string; headSha: string | null }>
  /** Every `auto-merge` record and every clear record of the PRs in `prs`. */
  automation: readonly AutomationRecord[]
  probes: MergeRefusalProbes
}

export interface MergeRefusalClearPick {
  key: SubjectKey
  sha: string
  /** The raw refusal, for the clear record's value. */
  refusal: string
  /** When the refusal was recorded. */
  at: string
}

/** The newest `heal:merge-cause-cleared` time at `sha`, or null; `spentMergeRecord` ignores a refusal at or before it. */
export function clearedAtOf(automation: readonly AutomationRecord[], sha: string): string | null {
  let newest: string | null = null
  for (const r of automation) if (r.rule === MERGE_CLEARED_RULE && r.key === sha && (newest === null || r.at > newest)) newest = r.at
  return newest
}

/**
 * The PRs whose newest refusal at the head sha has a cause that no longer holds: an auto-merge refusal while the repo allows auto-merge. A refusal at an older head is no refusal of this PR any more
 * (`spentMergeRecord` reads the head's own records), and a sha with a clear record is picked once.
 */
export function pickMergeRefusalClears(input: MergeRefusalClearInput): MergeRefusalClearPick[] {
  const picks: MergeRefusalClearPick[] = []
  for (const pr of input.prs) {
    if (pr.headSha === null) continue
    const sha = pr.headSha
    const mine = input.automation.filter((r) => r.key === sha)
    const refusals = mine.filter((r) => r.rule === 'auto-merge' && r.value !== null && !isChecksFailing(r.value))
    const newest = refusals.reduce<AutomationRecord | null>((best, r) => (best === null || r.at >= best.at ? r : best), null)
    if (newest === null || newest.value === null) continue
    const cleared = clearedAtOf(mine, sha)
    if (cleared !== null && cleared >= newest.at) continue
    if (refusalCause(newest.value).code !== 'auto-merge-off') continue
    if (input.probes.autoMergeAllowed(pr.repo) !== true) continue
    picks.push({ key: pr.key, sha, refusal: newest.value, at: newest.at })
  }
  return picks
}
