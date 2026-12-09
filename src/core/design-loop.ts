// docketship#2760 (epic #2389): the design loop's pure half: the panel score, the keep rule, the stop rule and the change brief. Pure: no I/O, no clock read. reqts/design-loop.md.
import { PERSONAS, type ScreenshotReport } from './design-judge.ts'
import { ownerName } from './owner.js'

/** What the loop compares between rounds: each persona's score over a target's shots, and their mean. */
export interface Panel {
  mean: number
  /** Persona id to that persona's mean score over the shots. */
  scores: Record<string, number>
}

const round2 = (value: number): number => Math.round(value * 100) / 100
const mean = (values: readonly number[]): number => values.reduce((sum, v) => sum + v, 0) / values.length
/** Floating-point slack for a fall of exactly 1 (6.3 to 5.3). */
const SLACK = 1e-9

/** The most a persona's score may fall in a kept change. */
const MAX_PERSONA_DROP = 1

/** A persona's score is its mean over the shots; the panel mean is the mean of those scores. Both to two decimals. */
export function panelOf(reports: readonly ScreenshotReport[]): Panel {
  if (reports.length === 0) throw new Error('no report to score')
  const scores: Record<string, number> = {}
  for (const persona of PERSONAS) {
    const each = reports.map((report) => {
      const found = report.personas.find((p) => p.id === persona.id)
      if (found === undefined) throw new Error(`${report.screenshot} has no score for ${persona.id}`)
      return found.score
    })
    scores[persona.id] = round2(mean(each))
  }
  return { mean: round2(mean(Object.values(scores))), scores }
}

/** Whether `after` replaces `before`, and when not, why. A change is kept only when the mean rises and no persona falls by more than `MAX_PERSONA_DROP`. */
export function keepVerdict(before: Panel, after: Panel): { keep: true } | { keep: false; reason: string } {
  if (!(after.mean > before.mean)) return { keep: false, reason: `the panel mean did not rise (${before.mean} to ${after.mean})` }
  for (const [id, was] of Object.entries(before.scores)) {
    const now = after.scores[id]
    if (now === undefined) return { keep: false, reason: `the new panel has no score for ${id}` }
    if (was - now > MAX_PERSONA_DROP + SLACK) return { keep: false, reason: `${id} fell from ${was} to ${now}, more than ${MAX_PERSONA_DROP}` }
  }
  return { keep: true }
}

/** True when every persona is at the bar or above. */
export function meetsBar(panel: Panel, bar: number): boolean {
  return Object.values(panel.scores).every((score) => score >= bar)
}

/** One screen the loop improves. */
export interface LoopTarget {
  name: string
  /** `design render --only` prefix: the shots of this target. */
  shotPrefix: string
  /** docketship#3323: a shot whose file name starts with this is left out, though `shotPrefix` matches it: a mockup the target's source does not draw. */
  skipPrefix?: string
  /** The source directory a change may edit, relative to the checkout root. */
  editDir: string
  /** The tests a kept change must pass, run as a command in the checkout root. */
  guard: readonly [string, ...string[]]
  /** What a change must keep, as sentences for the brief. */
  limits: readonly string[]
}

export const FRAME_TARGET: LoopTarget = {
  name: 'frame',
  shotPrefix: 'frame',
  skipPrefix: 'frame-layout',
  editDir: 'src/frame/page/',
  guard: ['pnpm', 'exec', 'vitest', 'run', '--maxWorkers=2', 'tests/unit/frame-page.test.tsx', 'tests/integration/frame-bundle.test.ts'],
  limits: [
    'The page is drawn at 1280x800 and must render under 500 DOM nodes.',
    'No text may be under 14 px, and nothing may sit in the outer 24 px of the page.',
    "The wall frame's WebView is Chrome 44: no CSS grid, no `var(--x)` and no flex `gap`.",
    'Keep the heartbeat dot (`.topbar .heartbeat`) visible: no `display: none`, `visibility: hidden`, `opacity: 0` or zero size on it or its top bar.',
    'Do not change what data the frame shows: leave the data readers, the shape of `frame.json` and every shown text and number as they are. Change layout, size, colour, spacing, weight and emphasis only.',
  ],
}

/** docketship#2761: the picker page, shot at phone and desktop size from the typical scene (a needs-you, a running, a blocked and a ready row). */
export const PICKER_TARGET: LoopTarget = {
  name: 'picker',
  shotPrefix: 'picker-typical',
  editDir: 'src/page/',
  guard: ['pnpm', 'exec', 'vitest', 'run', '--maxWorkers=2', 'tests/unit/v2-rows-page.test.tsx', 'tests/unit/page-rows-model.test.ts', 'tests/unit/layout-css.test.ts', 'tests/unit/page-html.test.ts'],
  limits: [
    'The page is shot at 390x844 (' + ownerName() + ' reads it on his phone) and 1440x900.',
    'Change layout, size, colour, spacing, weight and emphasis in the `.css` files, `layout-css.ts` and the markup of `v2/rows-v2.tsx`, `v2/rows-v2-expand.tsx` and `row-actions.tsx`.',
    'Do not change which rows show, which list a row sits in, any shown text, or which buttons a row offers: leave `rows-model.ts`, `page-state.ts`, the `hub-*.ts` readers and `src/core/` as they are. Blocked on you holds only decisions ' + ownerName() + ' owes; FYI notices stay out of it.',
    'Buttons keep their labels and their order within a row.',
  ],
}

/** The targets `docketship design loop` accepts. */
export const LOOP_TARGETS: Readonly<Record<string, LoopTarget>> = { frame: FRAME_TARGET, picker: PICKER_TARGET }

const percent = (fraction: number): string => `${Math.round(fraction * 100)}%`

/** The brief the change command reads: the findings of each persona under the bar, where it may edit, and what it must keep. */
export function changePrompt(target: LoopTarget, reports: readonly ScreenshotReport[], bar: number): string {
  const { scores } = panelOf(reports)
  const sections = PERSONAS.filter((persona) => (scores[persona.id] ?? 0) < bar).map((persona) => {
    const lines = reports.flatMap((report) =>
      (report.personas.find((p) => p.id === persona.id)?.findings ?? []).map(
        (f) => `- ${report.screenshot}, the box at x ${percent(f.region.x)}, y ${percent(f.region.y)}, ${percent(f.region.width)} wide, ${percent(f.region.height)} high: ${f.note}`,
      ),
    )
    return [`${persona.id} (${persona.name}) scores ${scores[persona.id]} and needs: ${persona.need}.`, ...lines].join('\n')
  })
  return [
    `You improve the design of the docketship ${target.name} screen. A panel of judges scored its screenshots; every judge must reach ${bar} out of 10.`,
    '',
    `Edit only the files under ${target.editDir} (relative to the current directory). Make the smallest set of changes that answers the findings below, and run no command.`,
    '',
    'Findings of the judges under the bar:',
    '',
    sections.join('\n\n'),
    '',
    'Keep these limits; a change that breaks one is reverted:',
    ...target.limits.map((limit) => `- ${limit}`),
    '',
    'A change is kept only when the panel mean rises and no judge falls by more than 1.',
  ].join('\n')
}
