import type { CSSProperties, JSX } from 'react'
import './skeleton.css'

// docketship#5472 (interface rule 4): a panel that has no answer yet paints blocks at the size its answer will take, so the page does not move when the answer lands. The blocks are
// decoration: the panel's own `aria-busy` (set by `Panel` while a read it shows is loading) tells a screen reader the panel is still reading.

/** Widths the stacked blocks cycle through, so a column of them reads as lines of text and not as one slab. */
const WIDTHS: readonly string[] = ['100%', '86%', '94%', '72%']

interface SkeletonProps {
  /** What the blocks stand in for ("steps"); the wrapper's `data-skeleton`, which tests and the design judge read. */
  label: string
  /** How many blocks stand in a column. */
  rows?: number
  /** Each block's height in px: the height of one row of the answer. */
  rowHeight?: number
  /** The space between blocks in px: the gap between rows of the answer. */
  gap?: number
  style?: CSSProperties
}

/** The height a column of `rows` blocks takes: what the answer's own column is reserved to match. */
const skeletonHeight = (rows: number, rowHeight: number, gap: number): number => rows * rowHeight + Math.max(0, rows - 1) * gap

/** A column of fixed-height blocks inside a panel frame, for a body whose read has not answered. */
export function Skeleton({ label, rows = 3, rowHeight = 18, gap = 10, style }: SkeletonProps): JSX.Element {
  return (
    <div data-testid="v2-skeleton" data-skeleton={label} aria-hidden="true" className="v2-skel-col" style={{ gap, height: skeletonHeight(rows, rowHeight, gap), ...style }}>
      {Array.from({ length: rows }, (_, i) => <span key={i} className="v2-skel" data-skeleton-block="" style={{ height: rowHeight, width: WIDTHS[i % WIDTHS.length] }} />)}
    </div>
  )
}

/** One block of an exact size, for a control or a figure that has its own box (a toggle, a count). */
export function SkeletonBlock({ label, width, height, radius = 6, style }: { label: string; width: number | string; height: number; radius?: number; style?: CSSProperties }): JSX.Element {
  return <span data-testid="v2-skeleton" data-skeleton={label} aria-hidden="true" className="v2-skel" data-skeleton-block="" style={{ display: 'inline-block', width, height, borderRadius: radius, verticalAlign: 'middle', ...style }} />
}

/** The label a page shows beside a panel's head while it draws the last good answer and a fresh read runs. */
export function Updating({ updating, style }: { updating: boolean; style?: CSSProperties }): JSX.Element | null {
  return updating ? <span data-testid="v2-updating" aria-live="polite" className="v2-updating" style={style}>Updating…</span> : null
}
