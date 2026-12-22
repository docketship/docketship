// docketship#318: the needs card of the nightly status review. The newest report raises one card, `env:status-review`, that lists its owner steps oldest first (age, text, link to the row) and counts the
// repairs it names per kind. The card is no issue, so no GitHub read follows it. A report with no owner step and no repair raises no card, a skipped report raises none, and Dismiss writes a
// `status-review-dismissed` record keyed by the report's due instant, so the card stays away until the next report. Pure: the report and the dismissals are arguments.
import type { AutomationRecord, Presentation } from '../../../../src/core/model.ts'
import type { PageRow } from '../../../../src/core/page-rows-types.ts'

/** The row key of the card. */
export const STATUS_REVIEW_CARD_KEY = 'env:status-review'

/** The record rule of a Dismiss; its key is the due instant of the report it dismissed. */
export const STATUS_REVIEW_DISMISSED_RULE = 'status-review-dismissed'

/** The stall kinds whose `clears` text is a step only the owner can take. */
const OWNER_STEP_KINDS: ReadonlySet<string> = new Set(['owner-blocker', 'owner-step-waiting', 'after-merge-step'])

const HOUR_MS = 60 * 60_000
const DAY_MS = 24 * HOUR_MS

/** One stall of a report, as the card reads it. */
interface CardStall {
  kind: string
  subject: string
  since?: string | undefined
  detail: string
  clears: string
}

/** One repair result of a report, as the card counts it (docketship#317 writes it). Only `result: 'repaired'` counts as made. */
interface CardRepair {
  repair: string
  subject: string
  result: string
}

/** A parsed report the card reads: the `report` kind of the `status-review` service's view. */
export interface CardReport {
  dueAt: string
  kind: 'report' | 'skipped'
  stalls?: readonly CardStall[]
  repairs?: readonly CardRepair[] | undefined
}

const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`

function ageText(ms: number): string {
  if (ms >= DAY_MS) return plural(Math.floor(ms / DAY_MS), 'day')
  return plural(Math.max(0, Math.floor(ms / HOUR_MS)), 'hour')
}

/** `story:acme/app#7` to its repo and GitHub page; undefined for a key that names neither. */
function subjectPage(subject: string): { repo: string; url: string } | undefined {
  const colon = subject.indexOf(':')
  const hash = subject.lastIndexOf('#')
  const kind = subject.slice(0, colon).toLowerCase()
  const repo = subject.slice(colon + 1, hash)
  const number = subject.slice(hash + 1)
  if (colon < 1 || hash < colon || !['story', 'epic', 'pr'].includes(kind) || !repo.includes('/') || !(Number(number) > 0)) return undefined
  return { repo, url: `https://github.com/${repo}/${kind === 'pr' ? 'pull' : 'issues'}/${Number(number)}` }
}

/** The newest report in `reports` and whether the owner dismissed it, or null when there is none. */
export function newestReport(reports: readonly CardReport[], records: readonly AutomationRecord[]): { report: CardReport; dismissed: boolean } | null {
  const newest = [...reports].sort((a, b) => Date.parse(b.dueAt) - Date.parse(a.dueAt))[0]
  if (newest === undefined) return null
  return { report: newest, dismissed: records.some((r) => r.rule === STATUS_REVIEW_DISMISSED_RULE && r.key === newest.dueAt) }
}

/** The repairs of a report that were made, counted per repair kind, the most repairs first and then by kind. */
function repairCounts(repairs: readonly CardRepair[]): Array<[string, number]> {
  const counts = new Map<string, number>()
  for (const repair of repairs) if (repair.result === 'repaired') counts.set(repair.repair, (counts.get(repair.repair) ?? 0) + 1)
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
}

/** The card for the newest report, or no rows when it holds nothing to show or the owner dismissed it. */
export function statusReviewCardRows(reports: readonly CardReport[], records: readonly AutomationRecord[]): PageRow[] {
  const newest = newestReport(reports, records)
  if (newest === null || newest.dismissed || newest.report.kind !== 'report') return []
  const { dueAt } = newest.report
  const dueMs = Date.parse(dueAt)
  const steps = (newest.report.stalls ?? [])
    .filter((stall) => OWNER_STEP_KINDS.has(stall.kind))
    .sort((a, b) => (a.since === undefined ? Number.POSITIVE_INFINITY : Date.parse(a.since)) - (b.since === undefined ? Number.POSITIVE_INFINITY : Date.parse(b.since)) || a.subject.localeCompare(b.subject))
  const repairs = (newest.report.repairs ?? []).filter((repair) => repair.result === 'repaired')
  if (steps.length === 0 && repairs.length === 0) return []
  const lines = steps.map((stall) => {
    const age = stall.since === undefined ? 'age not recorded' : ageText(dueMs - Date.parse(stall.since))
    const page = subjectPage(stall.subject)
    return `- ${age}: ${stall.detail}. Step: ${stall.clears}${page === undefined ? '' : ` (${page.url})`}`
  })
  const made = repairCounts(repairs).map(([kind, count]) => `${count} ${kind}`)
  const why = [
    `${plural(steps.length, 'owner step')}${steps.length === 0 ? '' : ', oldest first'}:`,
    ...lines,
    ...(repairs.length === 0 ? [] : [`Repairs made: ${made.join(', ')}`]),
  ].join('\n')
  const first = steps.map((stall) => subjectPage(stall.subject)).find((page) => page !== undefined) ?? repairs.map((repair) => subjectPage(repair.subject)).find((page) => page !== undefined)
  const when = `${dueAt.replace('T', ' ').slice(0, 16)} UTC`
  const title = `Nightly review: ${plural(steps.length, 'owner step')}, ${plural(repairs.length, 'repair')} made`
  const presentation: Presentation = {
    section: 'needs-you',
    need: 'review',
    label: `Reported at ${when}`,
    primary: 'dismiss',
    actions: [{ op: 'dismiss' }],
    decision: {
      question: `What did the nightly review of ${when} find and do?`,
      why,
      options: [{ op: 'dismiss', label: 'Dismiss', outcome: 'Hides this card until the next nightly report' }],
      pick: 'dismiss',
    },
  }
  return [
    {
      key: STATUS_REVIEW_CARD_KEY,
      kind: 'env',
      repo: first?.repo ?? '',
      title,
      url: first?.url ?? '',
      state: { kind: 'idle', facts: { kind: 'needs-owner', need: 'review', detail: title }, t3: 'ok' },
      presentation,
      annotations: { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false },
      hidden: false,
      project: '',
      number: 0,
      epic: null,
      blockedBy: [],
      filedAt: dueAt,
      updatedAt: null,
      labels: [],
      labelColors: {},
      ladderId: null,
      epicCode: null,
      about: null,
      goal: null,
      why: null,
      reviewScreenshotUrl: null,
      closes: [],
      waitingOn: null,
      fixNote: null,
      threadUrl: null,
      threadMachine: null,
      threadNote: null,
      threadStartedAt: null,
      launchEnvironmentId: null,
      lagging: false,
      questions: [],
      children: [],
      headSha: null,
    },
  ]
}
