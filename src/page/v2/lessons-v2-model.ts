// docketship#5082 (reqts/v2-subpages.md, Lessons): what the /v2 Lessons page draws from the hub's lessons: the groups in page order, the status line's counts, and each lesson's line. Pure.
import { lessonSourceOf, shortThreadId, shownState, type LessonState } from '../../core/lesson.js'
import type { PageLesson } from '../lessons-api.js'

/** The groups in the order the page lists them. A lesson whose rule PR is open is not promoted yet, so it sits under Active. */
export const LESSON_GROUPS = ['proposed', 'active', 'promoted', 'superseded', 'retired'] as const
export type LessonGroupId = (typeof LESSON_GROUPS)[number]

export interface LessonLine {
  id: string
  title: string
  /** The lesson's repo as the hub holds it; `*` for a cross-repo lesson. */
  repo: string
  /** The line under the title: where the lesson applies, and what a reader needs to place one of its state. */
  caption: string
  /** The lesson's rule text, as the hub stores it. */
  text: string
  /** The rule PR's link, when the lesson has one. */
  prUrl: string | null
  /** The rule PR as the caption names it (`RULE PR #N`), when the lesson has one; the page draws that words as a link to `url`. */
  pr: { number: number; url: string } | null
  /** The backfill file a cross-repo lesson came from (`~/.claude/MISTAKES.md`), or null. */
  backfill: string | null
  helped: number
  harmed: number
  /** `promotable` for a lesson past its repo's threshold, else the stored state. */
  state: LessonState['kind']
  verb: 'accept' | 'retire' | null
}

interface LessonsModel {
  total: number
  counts: Record<LessonGroupId, number>
  promotable: number
  groups: Record<LessonGroupId, LessonLine[]>
}

function captionOf(lesson: PageLesson): string {
  const { thread, file } = lessonSourceOf(lesson.source)
  const where = lesson.repo !== '*' ? lesson.repo.toUpperCase() : file === null ? 'ALL REPOS' : `ALL REPOS; BACKFILL: ${file}`
  if (lesson.state === 'proposed') return [where, `SEEN ${lesson.seen}`, ...(thread === null ? [] : [shortThreadId(thread)])].join(' · ')
  if (lesson.state === 'promoted' && lesson.promotion !== null) return `${where} · RULE PR #${lesson.promotion.pr.number}`
  // docketship#5470: a lesson with a rule PR still open sits under Active; its caption names the PR instead of dropping it.
  if (lesson.state === 'promoting' && lesson.promotion !== null) return `${where} · RULE PR #${lesson.promotion.pr.number} OPEN`
  if (lesson.state === 'superseded' && lesson.supersededBy !== null) return `${where} · SUPERSEDED BY ${lesson.supersededBy}`
  if (lesson.state === 'retired' && lesson.retiredWhy !== null) return `${where} · RETIRED: ${lesson.retiredWhy.toUpperCase()}`
  return where
}

function lineOf(lesson: PageLesson, now: number): LessonLine {
  const state = shownState({ lesson, distinctStories: lesson.distinctStories, promotion: lesson.promotion }, { promoteAfter: lesson.promoteAfter }, now)
  const verb = state === 'proposed' ? 'accept' : state === 'active' || state === 'promotable' ? 'retire' : null
  const pr = lesson.promotion === null ? null : { number: lesson.promotion.pr.number, url: lesson.promotion.pr.url }
  return { id: lesson.id, title: lesson.title, repo: lesson.repo, caption: captionOf(lesson), text: lesson.text, prUrl: pr?.url ?? null, pr, backfill: lessonSourceOf(lesson.source).file, helped: lesson.helped, harmed: lesson.harmed, state, verb }
}

export function lessonsV2Model(lessons: readonly PageLesson[], now: number): LessonsModel {
  const groups: Record<LessonGroupId, LessonLine[]> = { proposed: [], active: [], promoted: [], superseded: [], retired: [] }
  for (const lesson of lessons) groups[lesson.state === 'promoting' ? 'active' : lesson.state].push(lineOf(lesson, now))
  const counts = Object.fromEntries(LESSON_GROUPS.map((id) => [id, groups[id].length])) as Record<LessonGroupId, number>
  return { total: lessons.length, counts, promotable: groups.active.filter((line) => line.state === 'promotable').length, groups }
}
