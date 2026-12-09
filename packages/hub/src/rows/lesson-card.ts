// docketship#4075 (reqts/lessons.md § Where a Promote row sits): the `lesson:<id>` rows. A promotable lesson is a needs-you / promote card (Promote, Retire, Open lesson, Open evidence); a lesson whose rule
// PR is open waits as `Rule PR open: #N`. docketship#4855: where the hub promotes with no press, a lesson waits as queued, then while its promote thread runs. The rows are derived from the stored lessons at each compute, so a lesson stored before the hub started has its row at the first one. A lesson is no GitHub
// issue, so no GitHub read follows a row. Pure: `now` is an argument.
import { lessonSourceOf, owedRow, shortThreadId, type LessonPolicy } from '../../../../src/core/lesson.ts'
import type { Action, ActionOp, Presentation, RowState } from '../../../../src/core/model.ts'
import { rulePathOf } from '../../../../src/core/rule-file.ts'
import type { Lesson, LessonFacts } from '../../../../src/ports/lesson-store.ts'
import type { PageRow } from '../../../../src/core/page-rows-types.ts'

const KEY_PREFIX = 'lesson:'

/** The lesson a row key names, or undefined when the key is not a lesson row's. */
export function lessonIdOfRowKey(key: string): string | undefined {
  return /^lesson:(L-[1-9][0-9]*)$/.exec(key)?.[1]
}

const lessonPath = (id: string): string => `/api/lessons/${id}`

function fromText(source: unknown): string {
  const { thread, file } = lessonSourceOf(source)
  return thread !== null ? `thread ${shortThreadId(thread)}` : file !== null ? file : 'an unrecorded source'
}

/** Where the lesson came from: its source PR, else its source file in the repo, else its source thread when a machine's T3 holds it, else the lesson's own record. */
function evidenceUrl(lesson: Lesson, threadUrlFor: (threadId: string) => string | null): string {
  const { thread, pr, file } = lessonSourceOf(lesson.source)
  if (pr !== null) return `https://github.com/${lesson.repo}/pull/${pr}`
  // A path inside the repo; a path on one machine's disk (`~/...`, `/Users/...`) is no page.
  if (file !== null && !/^[~/]/.test(file)) return `https://github.com/${lesson.repo}/blob/HEAD/${file}`
  return (thread === null ? null : threadUrlFor(thread)) ?? lessonPath(lesson.id)
}

export interface LessonRowDeps {
  now: number
  threadUrlFor(threadId: string): string | null
  project(repo: string): string
  /** The policy of a lesson's repo, which sets its promote threshold. */
  policy(repo: string): LessonPolicy
  /** docketship#4855: whether the hub promotes a lesson of `repo` with no press. */
  autoPromotes(repo: string): boolean
}

function rowOf(facts: LessonFacts, deps: LessonRowDeps): { row: PageRow; changesAt: number | null } | null {
  const owed = owedRow(facts, deps.policy(facts.lesson.repo), deps.now, deps.autoPromotes(facts.lesson.repo))
  if (owed === null) return null
  const { lesson, distinctStories, promotion } = facts
  const { state } = owed.derivation
  const open = state.kind === 'promoting' ? state.pr ?? undefined : undefined
  const links: Partial<Record<ActionOp, string>> = { 'open-lesson': lessonPath(lesson.id), 'open-evidence': evidenceUrl(lesson, deps.threadUrlFor), ...(open === undefined ? {} : { 'open-pr': open.url }) }
  // `retire` is a thread's action on every other row, so the lesson's Retire has its own op.
  const actions: Action[] = owed.presentation.actions.flatMap((action): Action[] => {
    if (action === 'accept') return []
    const op: ActionOp = action === 'retire' ? 'retire-lesson' : action
    const href = links[op]
    return [href === undefined ? { op } : { op, href }]
  })
  const rulePath = promotion !== null && promotion.outcome === 'open' ? promotion.rulePath : rulePathOf(lesson.title)
  const firstSeen = { on: new Date(lesson.createdAt).toISOString().slice(0, 10), from: fromText(lesson.source) }
  const stalePr = state.kind === 'promotable' ? state.stalePr : undefined
  const presentation: Presentation =
    owed.presentation.section === 'waiting'
      ? { section: 'waiting', label: owed.presentation.label, primary: open === undefined ? 'open-lesson' : 'open-pr', actions }
      : {
          section: 'needs-you',
          need: 'promote',
          label: owed.presentation.label,
          primary: 'promote',
          actions,
          decision: {
            question: `${lesson.id}: ${lesson.title}`,
            why: `repo ${lesson.repo} · paths ${lesson.paths.length === 0 ? 'any' : lesson.paths.join(', ')} · first seen ${firstSeen.on} from ${firstSeen.from}`,
            options: [
              { op: 'promote', label: 'Promote', outcome: stalePr === undefined ? `Opens a PR that adds ${rulePath} to ${lesson.repo}` : `Keeps PR #${stalePr.number} open for 14 more days` },
              { op: 'retire-lesson', label: 'Retire', outcome: 'Retires the lesson, so no brief carries it again' },
              { op: 'open-lesson', label: 'Open lesson', outcome: 'The full record of the lesson' },
              { op: 'open-evidence', label: 'Open evidence', outcome: 'Where the lesson came from' },
            ],
            lesson: { id: lesson.id, repo: lesson.repo, paths: lesson.paths, helped: lesson.helped, harmed: lesson.harmed, stories: distinctStories, text: lesson.text.trim(), rulePath, firstSeen, ...(stalePr === undefined ? {} : { stalePr }) },
          },
        }
  const rowState: RowState =
    presentation.section === 'waiting'
      ? { kind: 'idle', facts: { kind: 'in-review', prs: open === undefined ? [] : [open] }, t3: 'ok' }
      : { kind: 'idle', facts: { kind: 'needs-owner', need: 'promote', detail: owed.presentation.label }, t3: 'ok' }
  const at = new Date(lesson.createdAt).toISOString()
  const row: PageRow = {
    key: `${KEY_PREFIX}${lesson.id}`,
    kind: 'lesson',
    repo: lesson.repo,
    title: lesson.title,
    url: open?.url ?? lessonPath(lesson.id),
    state: rowState,
    presentation,
    annotations: { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false },
    hidden: false,
    project: deps.project(lesson.repo),
    number: Number(lesson.id.slice(2)),
    epic: null,
    blockedBy: [],
    filedAt: at,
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
  return { row, changesAt: owed.derivation.deadlineAt }
}

/** The rows of the lessons in `facts`, in the order given, and the earliest instant at which one of them changes by its deadline (infinity for none). */
export function lessonRows(facts: readonly LessonFacts[], deps: LessonRowDeps): { rows: PageRow[]; nextChangeAt: number } {
  const built = facts.flatMap((one) => rowOf(one, deps) ?? [])
  return { rows: built.map((b) => b.row), nextChangeAt: built.reduce((next, b) => Math.min(next, b.changesAt ?? Number.POSITIVE_INFINITY), Number.POSITIVE_INFINITY) }
}
