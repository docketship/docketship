// docketship#4076 (reqts/lessons.md § The story row and a Lessons page show what each lesson did): puts on each story row the lessons its brief carried, with their counters and what the brief's thread
// fetched. Pure over the reads it is given: `now` is an argument. A brief is read again only after a lesson write, and a row whose brief held is the same object as at the last call, so the row diff
// serializes nothing for it.
import { shownState, type LessonPolicy } from '../../../../src/core/lesson.ts'
import type { CarriedBrief } from '../../../../src/ports/lesson-store.ts'
import { currentThreadIdOf } from './page-rows.ts'
import type { PageCarriedLessons, PageRow } from '../../../../src/core/page-rows-types.ts'

export interface CarriedLessonsReads {
  carriedBrief(story: string, threadId: string | null): CarriedBrief | undefined
  /** Grows with every lesson write, so a held brief is known to be old. */
  version(): number
}

function briefOf(brief: CarriedBrief, threadId: string | null, now: number, policy: (repo: string) => LessonPolicy): PageCarriedLessons {
  return {
    thisThread: brief.threadId === threadId,
    lessons: brief.lessons.map((facts) => {
      const { id, title, helped, harmed } = facts.lesson
      return { id, title, helped, harmed, state: shownState(facts, policy(facts.lesson.repo), now), fetchedAt: facts.fetchedAt === null ? null : new Date(facts.fetchedAt).toISOString() }
    }),
  }
}

/** Returns the function one rows service keeps: the rows of a compute, each story row with its brief's lessons. `seal` is applied to each row it makes (the hub freezes it). */
export function createCarriedLessons(seal: (row: PageRow) => PageRow): (rows: readonly PageRow[], reads: CarriedLessonsReads | undefined, now: number, policy: (repo: string) => LessonPolicy) => PageRow[] {
  let version = Number.NaN
  const briefs = new Map<string, CarriedBrief | undefined>()
  const made = new WeakMap<PageRow, { sig: string; out: PageRow }>()
  return (rows, reads, now, policy) => {
    if (reads === undefined) return [...rows]
    const next = reads.version()
    if (next !== version) briefs.clear()
    version = next
    return rows.map((row) => {
      if (row.kind !== 'story') return row
      const threadId = currentThreadIdOf(row)
      const key = JSON.stringify([row.key, threadId])
      if (!briefs.has(key)) briefs.set(key, reads.carriedBrief(row.key, threadId))
      const brief = briefs.get(key)
      if (brief === undefined || brief.lessons.length === 0) return row
      const carriedLessons = briefOf(brief, threadId, now, policy)
      const sig = JSON.stringify(carriedLessons)
      const held = made.get(row)
      if (held?.sig === sig) return held.out
      const out = seal({ ...row, carriedLessons })
      made.set(row, { sig, out })
      return out
    })
  }
}
