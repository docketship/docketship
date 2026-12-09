// docketship#5428: the plain-words block of the Promote to rule card, shared by the v1 card (src/page/lesson-card.tsx) and the v2 Needs card (src/page/v2/needs-v2.tsx).
import type { LessonCardFacts } from './model.js'

/** What a lesson is and what Promote and Retire each do. A stale card names its open rule PR instead of the PR Promote would open. */
export function lessonExplainText(lesson: LessonCardFacts): string {
  if (lesson.stalePr !== undefined) {
    return `${lesson.id} is a lesson earlier threads wrote down; its rule PR #${lesson.stalePr.number} in ${lesson.stalePr.repo} is still open. Promote keeps that PR open for 14 more days. Retire closes it and stops any brief carrying ${lesson.id}.`
  }
  return `${lesson.id} is a lesson earlier threads wrote down; today each new brief in ${lesson.repo} carries it. Promote opens a PR that adds the rule file named below, so Claude reads the rule in every thread in ${lesson.repo} and no brief needs to carry ${lesson.id}. Retire stops any brief carrying ${lesson.id} and writes no rule file.`
}
