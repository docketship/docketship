// STL-10: shared names and text for the lifecycle views (the story swimlane and the Flow view tabs).
import type { Label, Stage } from '../../packages/core/src/story-lifecycle.js'

/** The stage order of the swimlane lanes and the board columns, top to bottom and left to right. */
export const LANE_ORDER = ['Shaping', 'Building', 'PR & CI', 'Merge', 'Done', 'Needs you', 'Held'] as const satisfies readonly Stage[]

/** The label order of the legend and the board rows. */
export const LABEL_ORDER = ['queued', 'working', 'waiting', 'stalled'] as const satisfies readonly Label[]

const MINUTE_MS = 60_000

/** A time as `<1m`, `45m`, `1h 30m`, `2d 3h`; `-` when the time is unknown. */
export function dwellText(ms: number | null): string {
  if (ms === null) return '-'
  const minutes = Math.floor(ms / MINUTE_MS)
  if (minutes < 1) return '<1m'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`
  return hours % 24 === 0 ? `${Math.floor(hours / 24)}d` : `${Math.floor(hours / 24)}d ${hours % 24}h`
}

export const timeText = (iso: string): string => new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

export const round = (value: number): number => Math.round(value * 10) / 10

export const movesText = (count: number): string => `${count} ${count === 1 ? 'move' : 'moves'}`
