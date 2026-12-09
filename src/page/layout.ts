/**
 * Grid layouts per panel width (`claude-conductor (retired) picker-page-design.md`, Narrow widths).
 * Each layout lists only its visible columns, so a hidden column never keeps
 * a grid track. Every layout's `minWidth` is the narrowest panel at which
 * the title still gets 40% of the row's content width; below it the next
 * layout (one more column dropped) takes over. `html.ts` turns this table
 * into CSS media queries; no zod or node imports (bundled for the browser).
 */
// No epic column (GRAPH-8, the owner 2026-10-07): a story's ladder id (`GRAPH-586`) already carries its epic
// prefix, so the row menu's Go to Epic links the epic instead.
export const COLUMNS = ['dot', 'id', 'title', 'signal', 'state', 'age', 'notes', 'action', 'menu'] as const
export type Column = (typeof COLUMNS)[number]
/** A viewer's column order (`column-order.ts` keeps it valid): every column once, dot first and menu last. */
export type ColumnOrder = readonly Column[]

/** Exported so the tree-line (project > epic > story hierarchy, `layout-css.ts`) can center on the dot column. */
export const DOT_TRACK = 10
/**
 * `action` (the owner, 2026-09-27): two 24px lucide icon buttons plus the 4px gap in
 * `.cell-action`. A wider track let the old emoji buttons paint over the age
 * column when the row hover filled the go button.
 */
/**
 * `menu` (PICKER-13, `claude-conductor (retired) picker-page-design.md` "Row menu"): the ⋯ trigger
 * button, 24px like the cell `Button`'s `size-6`. Deliberately absent from
 * `DROP_STEPS`/`DROP_ORDER` below: the row menu "shown at every width" is a
 * design requirement, not a layout that ever hides.
 */
const TRACK: Record<Exclude<Column, 'title' | 'state'>, number> = {
  dot: DOT_TRACK,
  id: 120, // PICKER-46 ladder handles; 120px (the owner, 2026-11-10, devtools-measured), up from 87px (2026-10-07) after GRAPH-8 ids began carrying the issue number (`GRAPH-586`)
  signal: 60,
  age: 30,
  notes: 130,
  action: 56,
  menu: 24,
}
/** State track (the owner, 2026-09-25): 45px at or above the md breakpoint, 30px below it, never wider than 45. */
const MD_BREAKPOINT = 768
const STATE_WIDE = 45
const STATE_NARROW = 30
const GAP = 8
const PAD = 20
const COMPACT_PAD = 12
const TITLE_SHARE = 0.4
const TITLE_TRACK = `minmax(${TITLE_SHARE * 100}%,1fr)`
/**
 * Where notes shows, title and notes split the row's flexible space 1:2 (the owner, 2026-11-02: he reads notes and
 * almost never the title), so title is a third of it and the 40% floor no longer applies. Exported for the
 * grouped template in `layout-css.ts`.
 */
export const TITLE_WITH_NOTES_TRACK = 'minmax(0,1fr)'
export const NOTES_FLEX_TRACK = 'minmax(0,2fr)'


/**
 * Design drop order: notes, then signal, then age and id together
 * (the owner, 2026-09-25: state matters more than age when the panel narrows).
 * The last step also turns the action into an icon button, leaving dot,
 * title, state and action.
 */
const DROP_STEPS: readonly (readonly Column[])[] = [['notes'], ['signal'], ['age', 'id']]
const DROP_ORDER: readonly Column[] = DROP_STEPS.flat()

export interface Layout {
  columns: Column[]
  hidden: Column[]
  /** Icon-only action button and tighter row padding. */
  compact: boolean
  pad: number
  template: string
  /** Narrowest panel width (px) this layout serves; the last layout serves everything below. */
  minWidth: number
  /** State track is 30px (below the md breakpoint) rather than 45px: the state cell needs a smaller font to fit. */
  stateNarrow: boolean
}

function trackPx(column: Exclude<Column, 'title' | 'state'>): number {
  return TRACK[column]
}

function fixedWidth(columns: Column[], stateWide: boolean): number {
  const fixed = columns.reduce((sum, c) => {
    if (c === 'title') return sum
    if (c === 'state') return sum + (stateWide ? STATE_WIDE : STATE_NARROW)
    return sum + trackPx(c)
  }, 0)
  return fixed + GAP * (columns.length - 1)
}

function minWidthFor(columns: Column[], pad: number, stateWide: boolean): number {
  return Math.ceil(fixedWidth(columns, stateWide) / (1 - TITLE_SHARE)) + 2 * pad
}

/**
 * Whether this layout's state track is 45px or 30px depends on the layout's
 * own minWidth threshold, which in turn depends on the state track's width:
 * try 45px first (the wide guess), and fall back to 30px only if that guess
 * would have served widths under the md breakpoint anyway. A second pass
 * never needs a third: shrinking the state track only lowers minWidth
 * further, so a result already under 768px stays under it.
 */
function resolveState(columns: Column[], pad: number, last: boolean): { stateWide: boolean; minWidth: number } {
  if (last) return { stateWide: false, minWidth: 0 }
  const wideGuess = minWidthFor(columns, pad, true)
  if (wideGuess >= MD_BREAKPOINT) return { stateWide: true, minWidth: wideGuess }
  return { stateWide: false, minWidth: minWidthFor(columns, pad, false) }
}

function build(hidden: Column[], compact: boolean, last: boolean, order: ColumnOrder): Layout {
  const columns = order.filter((c) => !hidden.includes(c))
  const pad = compact ? COMPACT_PAD : PAD
  const { stateWide, minWidth } = resolveState(columns, pad, last)
  const template = columns
    .map((c) => {
      if (c === 'title') return columns.includes('notes') ? TITLE_WITH_NOTES_TRACK : TITLE_TRACK
      if (c === 'notes') return NOTES_FLEX_TRACK
      if (c === 'state') return `${stateWide ? STATE_WIDE : STATE_NARROW}px`
      return `${trackPx(c)}px`
    })
    .join(' ')
  return { columns, hidden, compact, pad, template, minWidth, stateNarrow: !stateWide }
}

/**
 * Widest first. Both views share one table since GRAPH-8 dropped the epic column; `grouped` stays because
 * `layout-css.ts` swaps in its own widest grouped template. `order` is the viewer's column order (default `COLUMNS`);
 * which columns drop at each width goes by `DROP_STEPS` priority, never by position.
 */
export function layouts(_grouped: boolean, order: ColumnOrder = COLUMNS): Layout[] {
  const steps: Column[][] = []
  let hidden: Column[] = []
  steps.push(hidden)
  for (const step of DROP_STEPS) {
    const fresh = step.filter((c) => !hidden.includes(c))
    if (fresh.length === 0) continue
    hidden = [...hidden, ...fresh]
    steps.push(hidden)
  }
  // Report hidden columns in drop order so the table reads the same way the design does.
  const ordered = steps.map((h) => DROP_ORDER.filter((c) => h.includes(c)))
  return ordered.map((h, i) => build(h, i === ordered.length - 1, i === ordered.length - 1, order))
}

/**
 * The page's icon-only breakpoint: the width just above the narrowest
 * layout (dot/title/state/icon-action, PICKER-14's header pickers collapse
 * to an icon at the same width). The narrowest layout's own `minWidth` is 0
 * (it serves everything below the next one up), so this reads the
 * second-widest layout's threshold instead, the same value `layoutCss`
 * already uses to open that layout's media query. Single-project and
 * all-projects currently resolve to the same width; `Math.max` keeps the
 * header no narrower than either, if that ever changes.
 */
export function compactBreakpoint(): number {
  const widthOf = (grouped: boolean) => layouts(grouped).at(-2)?.minWidth ?? 0
  return Math.max(widthOf(false), widthOf(true))
}
