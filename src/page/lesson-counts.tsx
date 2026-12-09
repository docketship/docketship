// docketship#4076: a lesson's counters as the mockup writes them, `+7 / -0`, on the story row and the Lessons page. `plain` leaves them uncolored, as the mockup draws a proposed lesson.
import type { JSX } from 'react'

export function LessonCounts({ helped, harmed, plain = false }: { helped: number; harmed: number; plain?: boolean }): JSX.Element {
  return (
    <span className="lesson-counts">
      <span className={plain ? undefined : 'lesson-helped'}>+{helped}</span> / <span className={plain ? undefined : 'lesson-harmed'}>-{harmed}</span>
    </span>
  )
}
