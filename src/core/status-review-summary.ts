// What one nightly review did, in the words its page shows: a sentence per kind of action with a link to each subject. No entry asks the owner for anything; a question the review raised sits in Needs you,
// and the line here only says so. Pure: the report is the argument, and the page bundles this file.
import { evalLines, type EvalNightReport } from './eval-scores.js'

interface SummaryReport {
  stalls: ReadonlyArray<{ kind: string; subject: string }>
  repairs?: ReadonlyArray<{ repair: string; subject: string; result: string }>
  stories?: readonly string[]
  /** docketship#405: the night's eval scores, each case next to the last scored night's. */
  evals?: EvalNightReport
}

interface SummaryLink {
  label: string
  url: string
}

export interface SummaryLine {
  text: string
  links: SummaryLink[]
}

/** The stall kinds whose story already waits in Needs you. */
const WAITING_KINDS: ReadonlySet<string> = new Set(['owner-blocker', 'owner-step-waiting', 'after-merge-step', 'thread-ended-silent'])
/** A repo raises the ready-approval question only when at least this many of its ready stories wait for the label; the hub's card and this page share the number. */
export const READY_APPROVAL_MIN = 3

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`

/** `story:acme/app#7` to `app #7` and its GitHub page; null for a key that names no issue or PR. */
function linkOf(subject: string): SummaryLink | null {
  const [kind = '', ref = ''] = [subject.slice(0, subject.indexOf(':')), subject.slice(subject.indexOf(':') + 1)]
  const [repo = '', number = ''] = ref.split('#')
  if (!repo.includes('/') || !(Number(number) > 0)) return null
  return { label: `${repo.slice(repo.indexOf('/') + 1)} #${number}`, url: `https://github.com/${repo}/${kind === 'pr' ? 'pull' : 'issues'}/${number}` }
}

const linksOf = (subjects: readonly string[]): SummaryLink[] => [...new Set(subjects)].flatMap((s) => linkOf(s) ?? [])

/** The lines of one report, what the hub did first. A quiet night has one line. */
export function reviewSummary(report: SummaryReport): SummaryLine[] {
  const repairs = report.repairs ?? []
  const did = (kinds: readonly string[], result: string): string[] => repairs.filter((r) => kinds.includes(r.repair) && r.result === result).map((r) => r.subject)
  const lines: SummaryLine[] = []
  const add = (n: number, text: string, links: SummaryLink[]): void => void (n > 0 && lines.push({ text, links }))

  const settled = did(['settleFinished', 'settleReplaced'], 'repaired')
  add(settled.length, `Closed ${count(settled.length, 'finished thread')}`, linksOf(settled))
  const retried = did(['retryStart'], 'repaired')
  add(retried.length, `Retried ${count(retried.length, 'start')} that had failed`, linksOf(retried))
  const reviews = did(['restartReview'], 'repaired')
  add(reviews.length, `Started ${count(reviews.length, 'review')} on a newer version of a PR`, linksOf(reviews))
  const stories = report.stories ?? []
  add(stories.length, `Filed ${count(stories.length, 'story', 'stories')} to fix a repeating problem`, stories.map((url) => ({ label: `docketship #${url.slice(url.lastIndexOf('/') + 1)}`, url })))

  const again = did(['retryStart'], 'failed')
  add(again.length, `${count(again.length, 'start')} failed again; the next review retries ${again.length === 1 ? 'it' : 'them'}`, linksOf(again))
  const missed = repairs.filter((r) => r.repair !== 'retryStart' && r.result === 'failed').map((r) => r.subject)
  add(missed.length, `${count(missed.length, 'cleanup')} did not go through; the next review tries again`, linksOf(missed))
  const left = repairs.filter((r) => r.result === 'left')
  add(left.length, `Left ${count(left.length, 'item')} for the next review`, [])

  const byRepo = new Map<string, number>()
  for (const s of report.stalls) if (s.kind === 'needs-approval') {
    const repo = s.subject.slice(s.subject.indexOf(':') + 1).split('#')[0] ?? ''
    byRepo.set(repo, (byRepo.get(repo) ?? 0) + 1)
  }
  for (const [repo, n] of byRepo) if (n >= READY_APPROVAL_MIN) lines.push({ text: `Asked one question in Needs you: ${n} ready stories in ${repo.slice(repo.indexOf('/') + 1)} are not approved`, links: [] })
  const few = report.stalls.filter((s) => s.kind === 'needs-approval' && (byRepo.get(s.subject.slice(s.subject.indexOf(':') + 1).split('#')[0] ?? '') ?? 0) < READY_APPROVAL_MIN).map((s) => s.subject)
  add(few.length, `${count(few.length, 'other ready story is', 'other ready stories are')} not approved`, linksOf(few))
  const stuck = report.stalls.filter((s) => s.kind === 'ready-no-thread').map((s) => s.subject)
  add(stuck.length, `${count(stuck.length, 'ready story', 'ready stories')} did not start for no reason the hub can name; a second night files a story`, linksOf(stuck))
  if (lines.length === 0) lines.push({ text: 'Nothing needed fixing', links: [] })
  const evals = report.evals === undefined ? [] : evalLines(report.evals)
  const waiting = new Set(report.stalls.filter((s) => WAITING_KINDS.has(s.kind)).map((s) => s.subject.toLowerCase())).size
  add(waiting, `${count(waiting, 'story', 'stories')} waiting on you ${waiting === 1 ? 'was' : 'were'} already in Needs you`, [])
  for (const text of evals) lines.push({ text, links: [] })
  return lines
}
