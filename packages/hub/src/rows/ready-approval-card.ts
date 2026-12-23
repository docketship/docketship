// The one question the nightly review asks: a repo whose policy starts only `approved` stories holds several ready ones without the label. The review lists each as `needs-approval`; this file groups them into one
// card per repo, `env:<repo>@ready-approval`. Approve labels every story the card lists, and Leave them keeps those stories off the card for good. A repo with fewer than three is left to the review's page.
// The card reads the newest report and drops a story whose live row is no longer ready or already has the label. Pure: the report, the records and the rows are arguments.
import type { AutomationRecord, Presentation } from '../../../../src/core/model.ts'
import { READY_APPROVAL_MIN } from '../../../../src/core/status-review-summary.ts'
import type { PageRow } from '../../../../src/core/page-rows-types.ts'

/** The record rule of an answered card: `key` is the lowercase repo, `value` the JSON list of the issue numbers it listed. */
export const READY_APPROVAL_RULE = 'ready-approval-answered'

const KEY_SUFFIX = '@ready-approval'
const HOUR_MS = 60 * 60_000
/** A nightly review that has reported within this long is running, so the next one retries a failed start. */
const REVIEW_LIVE_MS = 36 * HOUR_MS

const keyOf = (repo: string): string => `env:${repo.toLowerCase()}${KEY_SUFFIX}`

/** The lowercase repo a card key names, or undefined when the key is not a ready-approval card's. */
export function repoOfReadyApprovalKey(key: string): string | undefined {
  return key.startsWith('env:') && key.endsWith(KEY_SUFFIX) ? key.slice('env:'.length, -KEY_SUFFIX.length) : undefined
}

/** A parsed report, as the `status-review` service answers it. */
export interface CardReport {
  dueAt: string
  kind: 'report' | 'skipped'
  stalls?: ReadonlyArray<{ kind: string; subject: string }>
}

type StoryRow = Pick<PageRow, 'key' | 'repo' | 'number' | 'title' | 'url' | 'labels' | 'filedAt'> & { presentation: Pick<PageRow['presentation'], 'section'> }

const newestOf = (reports: readonly CardReport[]): CardReport | undefined => [...reports].filter((r) => r.kind === 'report').sort((a, b) => Date.parse(b.dueAt) - Date.parse(a.dueAt))[0]

function answeredNumbers(records: readonly AutomationRecord[], repo: string): Set<number> {
  return new Set(records.filter((r) => r.rule === READY_APPROVAL_RULE && r.key === repo).flatMap((r): number[] => {
    try {
      const parsed: unknown = JSON.parse(r.value ?? '[]')
      return Array.isArray(parsed) ? parsed.filter((n): n is number => typeof n === 'number') : []
    } catch {
      return []
    }
  }))
}

/** The stories each repo's card lists, by lowercase repo, in issue order; a repo under {@link READY_APPROVAL_MIN} is left out. */
export function readyApprovalStories<R extends StoryRow>(reports: readonly CardReport[], records: readonly AutomationRecord[], rows: readonly R[]): Map<string, R[]> {
  const wanted = new Set((newestOf(reports)?.stalls ?? []).filter((s) => s.kind === 'needs-approval').map((s) => s.subject.toLowerCase()))
  const byRepo = new Map<string, R[]>()
  if (wanted.size === 0) return byRepo
  for (const row of rows) {
    if (!wanted.has(row.key.toLowerCase()) || row.presentation.section !== 'ready' || row.labels.includes('approved')) continue
    const repo = row.repo.toLowerCase()
    byRepo.set(repo, [...(byRepo.get(repo) ?? []), row])
  }
  for (const [repo, stories] of byRepo) {
    const answered = answeredNumbers(records, repo)
    const open = stories.filter((s) => !answered.has(s.number)).sort((a, b) => a.number - b.number)
    if (open.length < READY_APPROVAL_MIN) byRepo.delete(repo)
    else byRepo.set(repo, open)
  }
  return byRepo
}

/** The cards of {@link readyApprovalStories}, in repo order. */
export function readyApprovalRows(reports: readonly CardReport[], records: readonly AutomationRecord[], rows: readonly StoryRow[]): PageRow[] {
  const dueAt = newestOf(reports)?.dueAt ?? null
  return [...readyApprovalStories(reports, records, rows)].sort(([a], [b]) => a.localeCompare(b)).map(([, stories]) => {
    const repo = stories[0]!.repo
    const name = repo.slice(repo.indexOf('/') + 1)
    const title = `${stories.length} ready stories in ${name} wait for your approval`
    const presentation: Presentation = {
      section: 'needs-you',
      need: 'approve',
      label: `${stories.length} stories lack the approved label`,
      primary: 'dismiss',
      actions: [{ op: 'approve' }, { op: 'dismiss' }],
      decision: {
        question: `Let docketship start these ${stories.length} stories in ${name}?`,
        why: [`${name} starts only stories you have approved, and none of these is approved, so they sit untouched. Approve starts agents on them one after another. To approve only some, leave them here and approve each one on its own row.`, ...stories.map((s) => `- [#${s.number}](${s.url}) ${s.title}`)].join('\n'),
        options: [
          { op: 'dismiss', label: 'Leave them', outcome: 'Nothing starts, and docketship stops asking about these stories' },
          { op: 'approve', label: `Approve all ${stories.length}`, outcome: 'Adds the approved label to each story, and docketship starts them as slots free up' },
        ],
        pick: 'dismiss',
      },
    }
    return {
      key: keyOf(repo),
      kind: 'env',
      repo,
      title,
      url: `https://github.com/${repo}/issues`,
      state: { kind: 'idle', facts: { kind: 'needs-owner', need: 'approve', detail: title }, t3: 'ok' },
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
    }
  })
}

/** True when a nightly review reported within the last 36 hours, so the next one is coming. */
export function reviewIsLive(reports: readonly CardReport[], now: Date): boolean {
  return reports.some((r) => now.getTime() - Date.parse(r.dueAt) < REVIEW_LIVE_MS)
}

/** The page row of a start that failed: the nightly review retries it, so the row waits on the hub and asks the owner nothing. Its Retry and its other actions stay. */
export function awaitingRetry<R extends Pick<PageRow, 'presentation'>>(row: R): R {
  if (row.presentation.section !== 'needs-you') return row
  const { need: _need, decision: _decision, expect: _expect, ...rest } = row.presentation
  const cause = rest.label.replace(/^Retried once, stuck again \(/, '').replace(/\): retry or drop$/, '')
  return { ...row, presentation: { ...rest, section: 'waiting', label: `${cause}. The nightly review tries again` } }
}
