// docketship#1074: a wake goes to a thread only when the story made progress and the agent acts next. Pure: the automation rule and the app loop call these.

import { createHash } from 'node:crypto'
import { withReadyChecks } from './checks.js'
import type { AutomationRecord, CheckTiers, Facts, IssueFacts, PrSnapshot, SubjectKey } from './model.js'

export type NextActor = 'agent' | 'person' | 'nobody'

/** The `needs-decision` label a park adds, the repeat park among them; `label-sync` removes it once every `## Parked` bullet is answered. */
const PARK_LABEL = 'needs-decision'

/** This many identical fingerprints in a row mean the story did not move. */
const REPEAT_LIMIT = 3

/** A wake is sent when the fingerprint changed and the agent acts next; every other combination is skipped. */
export function wakeVerdict(changed: boolean, actor: NextActor): 'send' | 'skip' {
  return changed && actor === 'agent' ? 'send' : 'skip'
}

/**
 * A short hash of what counts as progress: the head sha, the PR's check state and each failing check with its failure signature, the story marker,
 * and the newest comment a human wrote. It holds no `|`, so it fits as the third segment of a wake record's value. A story with no PR (a nudge on a silent ending) fingerprints its issue facts alone.
 * docketship#4563: `tiers` is the repo's `checks` key; with `ready` set the check state and the failing list cover the ready contexts alone, so a batch context's flips never move the fingerprint.
 */
export function progressFingerprint(given: PrSnapshot | undefined, issue: IssueFacts | undefined, tiers?: CheckTiers): string {
  const pr = given === undefined ? undefined : withReadyChecks(given, tiers)
  const failing = (pr?.failingChecks ?? []).map((c) => `${c.name}:${c.signature}`).sort()
  const human = (issue?.recentComments ?? []).filter((c) => !c.isBot).reduce<{ login: string | null; createdAt: string } | null>((newest, c) => (newest === null || Date.parse(c.createdAt) > Date.parse(newest.createdAt) ? c : newest), null)
  const parts = [
    `head=${pr?.headSha ?? ''}`,
    `checks=${pr?.checks ?? ''}`,
    `failing=${failing.join(',')}`,
    `marker=${issue?.marker?.rawStatus ?? ''}:${issue?.marker?.reason ?? ''}`,
    `human=${human === null ? '' : `${human.login ?? ''}@${human.createdAt}`}`,
  ]
  return createHash('sha1').update(parts.join('\n')).digest('hex').slice(0, 12)
}

/**
 * Who moves the story next. `prFacts` is the PR row's facts: `needs-review` is a PR in `Merge: held`, which the owner merges.
 * A story parked for a decision waits on a person whatever its PR reads.
 */
export function nextActor(pr: PrSnapshot, issue: IssueFacts | undefined, prFacts: Facts | undefined): NextActor {
  if (issue?.labels.includes(PARK_LABEL) === true || issue?.marker?.status === 'needs-input') return 'person'
  if (prFacts?.kind === 'needs-review') return 'person'
  // A done or dropped story has nothing left for anyone to do.
  if (issue?.marker?.status === 'done' || issue?.marker?.status === 'dropped') return 'nobody'
  if (pr.checks === 'failure' || pr.mergeable === 'CONFLICTING' || pr.reviewDecision === 'CHANGES_REQUESTED') return 'agent' // tiered: callers pass a snapshot read through withReadyChecks
  // A pending PR stays 'agent': the runtime's `wakeEvent` sends nothing until the checks finish, and it needs the pending candidate to record its baseline.
  return 'agent'
}

/** The fingerprint segment of a wake record's value (`checks|mergeable|fingerprint`), or null for a record written before #1074. */
export function fingerprintOfValue(value: string | null): string | null {
  const segment = value?.split('|')[2]
  return segment === undefined || segment === '' ? null : segment
}

export interface WakeRepeat {
  story: SubjectKey
  threadId: string
  fingerprint: string
}

export interface WakeRepeatInput {
  automation: readonly AutomationRecord[]
  prs: readonly PrSnapshot[]
  issues: readonly IssueFacts[]
}

/**
 * The stories whose thread got `REPEAT_LIMIT` wakes in a row with one fingerprint, and no `wake-parked` record for it yet.
 * Each wake record names its PR in `key`; the PR's single closing story is the one parked.
 */
export function pickWakeRepeats(input: WakeRepeatInput): WakeRepeat[] {
  const byThreadAndPr = new Map<string, AutomationRecord[]>()
  for (const r of input.automation) {
    if (r.rule !== 'wake' || r.key === null) continue
    const k = `${r.threadId}\n${r.key}`
    byThreadAndPr.set(k, [...(byThreadAndPr.get(k) ?? []), r])
  }
  const out: WakeRepeat[] = []
  for (const [k, records] of byThreadAndPr) {
    const [threadId = '', prKey = ''] = k.split('\n')
    const recent = [...records].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).slice(-REPEAT_LIMIT).map((r) => fingerprintOfValue(r.value))
    const fingerprint = recent[0]
    if (recent.length < REPEAT_LIMIT || fingerprint === null || fingerprint === undefined || recent.some((f) => f !== fingerprint)) continue
    if (input.automation.some((r) => r.rule === 'wake-parked' && r.threadId === threadId && r.key === fingerprint)) continue
    const closes = input.prs.find((p) => p.key === prKey)?.closes ?? []
    const story = closes.length === 1 ? closes[0] : undefined
    if (story === undefined || !input.issues.some((i) => i.key === story && i.state === 'open')) continue
    out.push({ story, threadId, fingerprint })
  }
  return out
}

/**
 * The fingerprint a nudge record stores. The delivery writes `action.fingerprint` as the record's whole `value` (the bare 12-character hash),
 * so {@link fingerprintOfValue}, which reads the third `|` segment of a wake record, returns null for it. A value that carries `|` segments
 * keeps its third one, so a record in the wake shape still reads; a null or empty value reads null (a nudge with no fingerprint).
 */
export function nudgeFingerprintOfValue(value: string | null): string | null {
  if (value === null || value === '') return null
  return value.includes('|') ? fingerprintOfValue(value) : value
}
