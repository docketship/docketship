// docketship#4095 (reqts/agent-scorecard.md): what each merge, Fix, answer and revert event adds to the day rows. No I/O. `packages/hub/src/scorecard.ts` reads the events and writes the deltas.
// A delta carries an `eventKey`; the store adds a key once (`scorecard_seen`), so a redelivered or backfilled event adds nothing.
import { INTERNAL_RETRY_RULE } from './internal-retry.js'
import { OUTAGE_RETRY_RULE } from './outage-retry.js'

export type ScorecardMetric = 'hands-off-merge' | 'fix-first-try' | 'answer-time' | 'merge-reverted'

/** One row per repo (lowercase), UTC day and metric. A rate is `hits` of `total`; `answer-time` is `sumMs` over `total`. */
export interface ScorecardDay {
  repo: string
  day: string
  metric: ScorecardMetric
  hits: number
  total: number
  sumMs: number
}

export interface ScorecardDelta extends ScorecardDay {
  eventKey: string
  /** docketship#4098: the PR or issue the event is about. The store lists an event for the drill-down only when this is set. */
  number?: number
  title?: string
  /** A short note on what happened (`Fix 1, green`, `rerun, Fix 2`). */
  detail?: string
}

/** docketship#4098: one counted event as the drill-down lists it. `hit` is null for `answer-time`, whose event is a wait of `sumMs`. */
export interface ScorecardEvent {
  repo: string
  day: string
  metric: ScorecardMetric
  number: number
  title: string | null
  detail: string | null
  hit: boolean | null
  sumMs: number
  /** GitHub redirects `/pull/N` to `/issues/N` for an issue, so one link form serves both. */
  url: string
}

export const eventUrl = (repo: string, number: number): string => `https://github.com/${repo}/pull/${number}`

/** One closed pull request, as the scorecard reads it from GitHub. `commits` are in the PR's order. */
export interface ScorecardPr {
  number: number
  title: string
  body: string
  mergedAt: string | null
  closedAt: string | null
  /** True when the PR closes an issue: a closing keyword in its body, or GitHub's closing list. */
  closesStory: boolean
  /** True when GitHub's rollup over every check of the head reads `SUCCESS`. */
  headGreen: boolean
  commits: ReadonlyArray<{ authoredAt: string; agent: boolean; merge: boolean }>
}

/** A person's own commit: no agent among its authors, and no merge (an agent's merge of the base branch names no agent). */
const byPerson = (commit: ScorecardPr['commits'][number]): boolean => !commit.agent && !commit.merge

/** An automation record of a Fix rule, as the ledger holds it. */
export interface FixRecord {
  rule: string
  sha: string
  value: string | null
  at: string
}

/** The rules that, after a first Fix launch, mean the first try did not hold. */
const RETRY_RULES: ReadonlySet<string> = new Set(['fix-rerun', 'fix-relaunch', 'fix-base-retry', 'fix-escalated'])
/**
 * docketship#4209: the retries of a launch that failed. Each writes the PR's subject key (`pr:owner/repo#N`) as `key`, a null value before its send and `failed` when the send failed.
 * The internal and outage retries write the `fix` record of their own launch between the two; the config retry writes none.
 */
const LAUNCH_RETRY_RULES: ReadonlySet<string> = new Set([INTERNAL_RETRY_RULE, OUTAGE_RETRY_RULE, 'config-retry'])
export const isLaunchRetryRule = (rule: string): boolean => LAUNCH_RETRY_RULES.has(rule)
export const isFixRule = (rule: string): boolean => rule === 'fix' || RETRY_RULES.has(rule) || LAUNCH_RETRY_RULES.has(rule)

/** The UTC day of an ISO time. */
export const dayOf = (at: string): string => new Date(Date.parse(at)).toISOString().slice(0, 10)

/** An agent opened the PR when its first commit lists the agent among its authors. A PR a person opened stays a person's, whoever pushes to it later. */
export const agentOpened = (pr: ScorecardPr): boolean => pr.commits[0]?.agent === true

const delta = (eventKey: string, repo: string, day: string, metric: ScorecardMetric, counts: Partial<Pick<ScorecardDay, 'hits' | 'total' | 'sumMs'>>): ScorecardDelta => ({
  eventKey, repo, day, metric, hits: 0, total: 0, sumMs: 0, ...counts,
})

/** `hands-off-merge` for a merged agent PR that closes a story, or null. */
export function handsOffDelta(repo: string, pr: ScorecardPr): ScorecardDelta | null {
  if (pr.mergedAt === null || !agentOpened(pr) || !pr.closesStory) return null
  const rescued = pr.commits.some(byPerson)
  return { ...delta(`hands-off:${repo}#${pr.number}`, repo, dayOf(pr.mergedAt), 'hands-off-merge', { hits: rescued ? 0 : 1, total: 1 }), number: pr.number, title: pr.title, detail: rescued ? 'a person committed' : 'no human commit' }
}

/** `merge-reverted`'s total: one auto-merged PR, on its merge day. */
export const autoMergedDelta = (repo: string, number: number, mergeDay: string, title?: string): ScorecardDelta => ({
  ...delta(`auto-merged:${repo}#${number}`, repo, mergeDay, 'merge-reverted', { total: 1 }), number, ...(title === undefined ? {} : { title }), detail: 'auto-merged',
})

/** `merge-reverted`'s hit, once per reverted PR. It goes on that PR's merge day, so a day's hits never exceed its total. */
export const revertedDelta = (repo: string, number: number, mergeDay: string, title?: string): ScorecardDelta => ({
  ...delta(`reverted:${repo}#${number}`, repo, mergeDay, 'merge-reverted', { hits: 1 }), number, ...(title === undefined ? {} : { title }), detail: 'reverted',
})

type RevertTarget = { number: number } | { title: string }

/** `#N` or `owner/repo#N`, after a revert word. */
const PR_REF = String.raw`(?:([\w.-]+\/[\w.-]+))?#(\d+)`
const BODY_REVERTS_RE = new RegExp(String.raw`\bReverts\s+${PR_REF}`, 'i')
/** `type(scope)!: description`. */
const CONVENTIONAL_RE = /^([a-z]+)(?:\([^)]*\))?!?:\s*(.*)$/i
const TITLE_NOTE_RE = new RegExp(String.raw`\(reverts\s+${PR_REF}`, 'i')
const LEADING_REVERT_RE = new RegExp(String.raw`^reverts?\s+${PR_REF}`, 'i')

/** The PR a `PR_REF` match names, when it is one of `repo`'s. */
const namedIn = (repo: string, match: RegExpExecArray): RevertTarget[] =>
  match[1] === undefined || match[1].toLowerCase() === repo ? [{ number: Number(match[2]) }] : []

/**
 * The PR a conventional-commit revert title names (docketship#5045): a `(reverts #N)` note or a description that starts `revert #N`, which settles it, or else the body's `Reverts #N`
 * under the `revert` type. Any other title names none, so a word in a title or a body line alone counts nothing.
 */
function conventionalTargets(repo: string, title: string, body: string): RevertTarget[] {
  const [, type, description] = CONVENTIONAL_RE.exec(title) ?? []
  if (type === undefined || description === undefined) return []
  const named = TITLE_NOTE_RE.exec(description) ?? LEADING_REVERT_RE.exec(description) ?? (type.toLowerCase() === 'revert' ? BODY_REVERTS_RE.exec(body) : null)
  return named === null ? [] : namedIn(repo, named)
}

/**
 * The PRs a revert PR may name, best first; none for any other PR. A title is `Revert "..."` or a conventional-commit one (`conventionalTargets`). For `Revert "..."`, GitHub's
 * Revert button writes `Reverts owner/repo#N` in the body, which settles it. Without that line the quoted title is matched as a PR title (which here often ends with its story's
 * number), then its `(#N)` suffix is read as the PR a squash subject names.
 */
export function revertTargetsOf(repo: string, title: string, body: string): RevertTarget[] {
  const quoted = /^Revert "(.+)"/.exec(title)?.[1]
  if (quoted === undefined) return conventionalTargets(repo, title, body)
  const line = BODY_REVERTS_RE.exec(body)
  const named = line === null ? [] : namedIn(repo, line)
  if (named.length > 0) return named
  const suffix = /^(.*?)\s*\(#(\d+)\)$/.exec(quoted)
  return suffix?.[1] === undefined || suffix[2] === undefined ? [{ title: quoted }] : [{ title: quoted }, { number: Number(suffix[2]) }, { title: suffix[1] }]
}

interface FixTry {
  firstAt: string
  /** The PR's head when the first Fix was launched. */
  firstSha: string
  /** A second launch, a relaunch, a rerun, a base retry or an escalation. */
  retried: boolean
}

/**
 * The first Fix on a PR, from its records at or before `until`, or null when none launched. A `fix` record is written before the send, and a send that fails adds a second record
 * with a `failed` value for the same head, so a head's launches are its other records less its failed ones. A failed internal or outage retry cancels the `fix` record its own start wrote (docketship#4209);
 * a config retry that follows a failed first send is that Fix's launch, though it writes no `fix` record.
 */
export function fixTryOf(records: readonly FixRecord[], until: string): FixTry | null {
  const seen = records.filter((r) => Date.parse(r.at) <= Date.parse(until)).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  const open: FixRecord[] = []
  // When each launch retry last started, and the head of the last first send that failed.
  const started = new Map<string, string>()
  let failedSha: string | null = null
  const cancelLast = (match: (record: FixRecord) => boolean): void => {
    for (let i = open.length - 1; i >= 0; i -= 1) {
      const held = open[i]
      if (held !== undefined && match(held)) {
        open.splice(i, 1)
        return
      }
    }
  }
  for (const record of seen) {
    const failed = record.value?.startsWith('failed') === true
    if (record.rule === 'fix') {
      if (!failed) open.push(record)
      else {
        const index = open.map((r) => r.sha).lastIndexOf(record.sha)
        if (index >= 0) {
          open.splice(index, 1)
          failedSha = record.sha
        }
      }
    } else if (LAUNCH_RETRY_RULES.has(record.rule)) {
      if (!failed) {
        started.set(record.rule, record.at)
        if (record.rule === 'config-retry' && failedSha !== null) open.push({ ...record, sha: failedSha })
        continue
      }
      const since = Date.parse(started.get(record.rule) ?? record.at)
      cancelLast((held) => Date.parse(held.at) >= since && held.rule === (record.rule === 'config-retry' ? 'config-retry' : 'fix'))
    }
  }
  const first = open[0]
  if (first === undefined) return null
  return { firstAt: first.at, firstSha: first.sha, retried: open.length > 1 || seen.some((r) => RETRY_RULES.has(r.rule) && Date.parse(r.at) >= Date.parse(first.at)) }
}

/** `fix-first-try` for an agent PR whose first Fix ended: `green` or `merged` is a hit unless it was retried or a person's commit followed the launch; `closed` is a miss. */
export function fixDelta(repo: string, pr: ScorecardPr, fix: FixTry, end: { kind: 'green' | 'merged' | 'closed'; at: string }): ScorecardDelta | null {
  if (!agentOpened(pr)) return null
  const rescued = pr.commits.some((c) => byPerson(c) && Date.parse(c.authoredAt) > Date.parse(fix.firstAt))
  const hit = end.kind !== 'closed' && !fix.retried && !rescued
  const detail = hit ? `Fix 1, ${end.kind}` : end.kind === 'closed' ? 'closed unmerged' : fix.retried ? 'rerun or Fix 2' : 'a person committed'
  return { ...delta(fixEventKey(repo, pr.number), repo, dayOf(end.at), 'fix-first-try', { hits: hit ? 1 : 0, total: 1 }), number: pr.number, title: pr.title, detail }
}

export const fixEventKey = (repo: string, number: number): string => `fix:${repo}#${number}`

/** True while a core row waits for an answer. */
export const awaitsAnswer = (row: { section?: unknown; need?: unknown }): boolean => row.section === 'needs-you' && row.need === 'answer'

/** The lowercase repo a row log subject names (`owner/repo#N`, `pr:owner/repo#N`), or null for a subject with no repo. */
export const repoOfRowSubject = (subject: string): string | null => /^(?:[a-z]+:)?([\w.-]+\/[\w.-]+)#\d+$/.exec(subject)?.[1]?.toLowerCase() ?? null

/** `answer-time` for a wait that began at `since` and ended at `until`, on the day it ended. Keyed by the end, which the live log and its archive record alike. */
export const answerDelta = (repo: string, subject: string, since: string, until: string): ScorecardDelta => {
  const number = /#(\d+)$/.exec(subject)?.[1]
  return { ...delta(`answer:${subject}:${until}`, repo, dayOf(until), 'answer-time', { total: 1, sumMs: Math.max(0, Date.parse(until) - Date.parse(since)) }), ...(number === undefined ? {} : { number: Number(number) }), title: subject.replace(/^[a-z]+:/, '') }
}

/** The agent metrics. The audit scores (`src/core/audit-scores.ts`) share the day table and are read apart from these. */
export const SCORECARD_METRICS: readonly ScorecardMetric[] = ['hands-off-merge', 'fix-first-try', 'answer-time', 'merge-reverted']

/** The days the normal pools: this many UTC days, ending the day before `today`. */
export const NORMAL_DAYS = 14

/** What one or more day rows of one metric add up to. */
export interface Reading {
  hits: number
  total: number
  sumMs: number
}

/** One metric today, and the same metric pooled over the `NORMAL_DAYS` days before today. */
export interface MetricRate {
  metric: ScorecardMetric
  today: Reading
  normal: Reading
}

/** The UTC day `offset` days from `dayText` (`offset` below 0 is earlier). */
export const shiftDay = (dayText: string, offset: number): string => new Date(Date.parse(`${dayText}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10)

/**
 * `rates` for one repo's day rows (docketship#4096): each metric's reading on `today`, and its reading pooled over the 14 UTC days before `today`, so today is not compared with itself. A day
 * outside both windows adds to neither. Every metric appears, in `SCORECARD_METRICS` order, with all zeros when it has no row.
 */
export function rates(days: readonly ScorecardDay[], today: string): MetricRate[] {
  const first = shiftDay(today, -NORMAL_DAYS)
  const sum = (metric: ScorecardMetric, inWindow: (dayText: string) => boolean): Reading =>
    days.filter((d) => d.metric === metric && inWindow(d.day)).reduce((acc, d) => ({ hits: acc.hits + d.hits, total: acc.total + d.total, sumMs: acc.sumMs + d.sumMs }), { hits: 0, total: 0, sumMs: 0 })
  return SCORECARD_METRICS.map((metric) => ({
    metric,
    today: sum(metric, (d) => d === today),
    normal: sum(metric, (d) => d >= first && d < today),
  }))
}
