import { COLUMNS, compactBreakpoint, DOT_TRACK, layouts, NOTES_FLEX_TRACK, TITLE_WITH_NOTES_TRACK, type Column, type ColumnOrder, type Layout } from './layout.js'

// Fixed-column ledger per `claude-conductor (retired) picker-page-design.md` and its mockup
// `docs/design/picker/r4.html` (grid track widths and the pulse/glow animation are copied from
// there). This module holds layout only: colors come from `styles.css` and `theme-css.ts`, which
// follow T3's themes (issue #199) instead of the mockup's single dark palette.
const VIEWS = [
  // `:not(.groupby-epic)`: the by-epic root carries `view-single` too (`app.tsx`). Without the exclusion the
  // ungrouped rules also matched it, and since the two layout sets switch at different widths, a cell the
  // ungrouped layout hid (notes at 815-961px, signal at 560-706px) lost its cell while the grouped template
  // still kept its track, shifting every later cell one track left (the owner, 2026-09-30).
  { grouped: false, view: '.view-single:not(.groupby-epic)' },
  { grouped: true, view: '.view-all' },
  // By-epic (PICKER-8, the owner 2026-09-25): the epic-header row carries the epic; same widest template as
  // the all-projects view (`grouped: true`).
  { grouped: true, view: '.view-single.groupby-epic' },
] as const

// The widest grouped layout's grid-template-columns (the owner, 2026-09-30, devtools-measured):
// title shrinks from minmax(40%,1fr) to minmax(40%,0.3fr) and notes goes from a fixed 130px to a
// flexible minmax(0%,0.7fr), so a wide panel gives notes a share of the leftover space instead of
// letting title take all of it; action also trims 56px to 52px. The 40% title floor still pinned title wider
// than notes, so (the owner, 2026-11-02) title is minmax(0,1fr) and notes minmax(0,2fr): the same 1:2 split every
// layout with a notes column gets from `layout.ts`. The id track is 90px (the owner, 2026-10-06, devtools-measured: 69px, `layout.ts`'s, clipped ladder handles here). Only this layout: once notes drops
// at a narrower breakpoint there is no second flexible track to share space with, so title reverts
// to `layout.template`'s plain 1fr. Ungrouped (`.view-single`) keeps `layout.template` (the owner, 2026-10-07,
// devtools-measured after GRAPH-8 dropped the epic column).
/** `.row-grid`'s `column-gap` in `row.css`. */
const GRID_GAP = 8

const GROUPED_WIDE_TRACKS: Record<Column, string> = {
  dot: `${DOT_TRACK}px`,
  id: '90px',
  title: TITLE_WITH_NOTES_TRACK,
  signal: '60px',
  state: '45px',
  age: '30px',
  notes: NOTES_FLEX_TRACK,
  action: '52px',
  menu: '24px',
}

/** The widest grouped template with the tracks in the viewer's column order. */
export function groupedWideTemplate(order: ColumnOrder): string {
  return order.map((c) => GROUPED_WIDE_TRACKS[c]).join(' ')
}

/** ENV-4 (#744): one more 24px button track plus the 4px `.cell-action` gap, added to the action column when the Start environment dropdown shows. */
export const ENV_START_EXTRA_PX = 28

/** docketship#1497: a queued row shows Cancel, Move to top and Start now, so a page with a queued row adds the same 24px track plus 4px gap. */
export const QUEUED_EXTRA_PX = 28

/** `template` with the track at `actionIndex` widened by `extraPx`. */
export function withActionTrack(template: string, actionIndex: number, extraPx: number): string {
  return template
    .split(' ')
    .map((track, i) => (i === actionIndex ? `${Number.parseFloat(track) + extraPx}px` : track))
    .join(' ')
}

/** `template` with the track at `actionIndex` widened by `ENV_START_EXTRA_PX`. */
export function withEnvStartTrack(template: string, actionIndex: number): string {
  return withActionTrack(template, actionIndex, ENV_START_EXTRA_PX)
}

function layoutRules(view: string, layout: Layout, grouped: boolean, widest: boolean, order: ColumnOrder): string {
  const template = grouped && widest ? groupedWideTemplate(order) : layout.template
  const grid = `${view} .row-grid{grid-template-columns:${template};padding-left:${layout.pad}px;padding-right:${layout.pad}px;}`
  // ENV-4 (#744): `app.tsx` puts `env-start` on the page root when the bridge lists two or more environments; the header row and every row widen together.
  const envGrid = `${view}.env-start .row-grid{grid-template-columns:${withEnvStartTrack(template, layout.columns.indexOf('action'))};padding-left:${layout.pad}px;padding-right:${layout.pad}px;}`
  // docketship#1497: `app.tsx` puts `has-queued` on the page root while a queued row is in view. With `env-start` too, a queued row shows the dropdown and three buttons.
  const action = layout.columns.indexOf('action')
  const queuedTemplate = withActionTrack(template, action, QUEUED_EXTRA_PX)
  const queuedGrid = `${view}.has-queued .row-grid{grid-template-columns:${queuedTemplate};padding-left:${layout.pad}px;padding-right:${layout.pad}px;}`
  const queuedEnvGrid = `${view}.env-start.has-queued .row-grid{grid-template-columns:${withEnvStartTrack(queuedTemplate, action)};padding-left:${layout.pad}px;padding-right:${layout.pad}px;}`
  const hidden = layout.hidden.map((c) => `${view} .cell-${c}{display:none;}`).join('')
  // 30px state track (below the md breakpoint, `layout.ts` resolveState): a shrunk font read as unreadable
  // (the owner, 2026-09-25), so the narrow track shows an abbreviation (`grid.ts` `shortStateWord`) at the normal
  // 11px/weight 600 instead, with the full word still in the cell's title/aria-label. Measured in real Chrome
  // via CDP (`getBoundingClientRect`): "Done", the widest abbreviation, runs ~28.4px at 11px, inside the 30px track.
  const state = layout.stateNarrow
    ? `${view} .cell-state{font-size:var(--text-micro);font-weight:600;letter-spacing:0;}${view} .state-full{display:none;}${view} .state-short{display:inline;}`
    : ''
  // The tree-line centers on the dot column, which starts at the row's own left padding (the owner, 2026-09-25: PICKER-8 hierarchy lines).
  const treeLine = grouped ? `${view} .tree-line{left:${layout.pad + DOT_TRACK / 2}px;}` : ''
  // The expand panel's text starts where the title does (the owner, 2026-10-08): its left padding is every track
  // before the title (dot, and id where shown) plus the column gap after each.
  const beforeTitle = template.split(' ').slice(0, layout.columns.indexOf('title'))
  const expandPad = beforeTitle.reduce((sum, track) => sum + Number.parseFloat(track) + GRID_GAP, 0)
  const expand = `${view} .row-expand{padding-left:${expandPad}px;}`
  return grid + envGrid + queuedGrid + queuedEnvGrid + hidden + state + treeLine + expand
}

// The state cell's default (wide, >=768px) size: `--text-micro` (11px on the Rows page)/weight 600/letter-spacing -0.01em (the owner,
// 2026-09-25: at the wide 45px track, 11.5px/500 clipped "Running" to "Runni…"; the widest word still has to clear the 45px track, measured
// in real Chrome with `getBoundingClientRect`, see the PR). Unscoped and
// unwrapped (no media query): every narrower layout's `layoutRules` overrides it via `.stateNarrow`.
// Kept alongside the narrow override here (rather than in `styles.css`) since both sizes are the
// same breakpoint concern task 10's ported page-html.test.ts assertion checks against this module.
const CELL_STATE_DEFAULT = '.cell-state{font-size:var(--text-micro);font-weight:600;letter-spacing:-0.01em;}'

/**
 * Narrow widths (claude-conductor (retired) picker-page-design.md): one media query per layout in
 * `layout.ts`, widest first. Each query sets its own track list with the
 * hidden columns removed, so no hidden column keeps width, and the action
 * track sits directly after the last visible column.
 *
 * Moved verbatim from `html.ts` (PICKER-17 task 6); served at `GET
 * /layout.css` (`app.ts`), separate from the Tailwind-built `/page.css`
 * (task 3/11) since this is generated code with no build step.
 */
// PICKER-14 (claude-conductor (retired) picker-page-design.md "Provider and approval pickers"):
// the header's model dropdown collapses to `.model-icon-btn` at the width
// the narrowest row-grid layout takes over (`layout.ts`'s `compactBreakpoint`,
// named for that layout, not for the row action buttons: those are icon-only
// at every width since PICKER-32). Unscoped by view (the header is not
// nested under a grid layout), unlike `layoutRules` above.
const MODEL_PICKER_DEFAULT = '.model-icon-btn{display:none;}'
function modelPickerCompactRule(): string {
  const width = compactBreakpoint() - 1
  return `@media (max-width: ${width}px){.model-select{display:none;}.model-icon-btn{display:inline-flex;}}`
}
export function layoutCss(order: ColumnOrder = COLUMNS): string {
  const media = VIEWS.map(({ grouped, view }) => {
    const all = layouts(grouped, order)
    return all
      .map((layout, i) => {
        const rules = layoutRules(view, layout, grouped, i === 0, order)
        const wider = all[i - 1]
        return wider === undefined ? rules : `@media (max-width: ${wider.minWidth - 1}px){${rules}}`
      })
      .join('\n')
  }).join('\n')
  return `${CELL_STATE_DEFAULT}\n${MODEL_PICKER_DEFAULT}\n${modelPickerCompactRule()}\n${media}`
}
