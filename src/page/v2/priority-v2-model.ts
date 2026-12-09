import { epicDisplayName } from '../../core/epic-name.js'
import { cycles as cyclesOf, type RepoOrder } from '../../core/story-order.js'
import type { StoryState } from '../../core/story-state.js'
import type { OrderView } from '../priority-types.js'

// docketship#5082 (reqts/v2-subpages.md, Priority): what the /v2/priority page draws, derived from the same `GET /api/order/<repo>` view the current /priority page reads. Pure: no I/O.

/** An expanded epic with this many open stories or fewer lists them all; a bigger one lists its next `STORIES_LISTED_OVER` before the "N more stories" link. The approved mockup draws exactly this: 3 of 3 stories for Portable loop, 2 and "3 MORE STORIES" for Hub CPU cost (5 left). */
const STORIES_ALL_UP_TO = 3
const STORIES_LISTED_OVER = 2
/** How many of an epic's `open` stories its expanded list draws before "N more stories". */
export const listedStories = (open: number): number => (open <= STORIES_ALL_UP_TO ? open : STORIES_LISTED_OVER)
/** Epics listed before "N more epics". The mockup lists 8. */
export const EPICS_SHOWN = 8
/** The amber segment of a bar never draws narrower than this share, so one waiting story in a big epic stays visible (the mockup draws 2.5% for 1 of 50). */
const MIN_AMBER = 2.5
/** The percent an epic with an open story shows at most. */
const MAX_OPEN_PERCENT = 99

export interface StoryLine {
  ref: string
  number: number
  title: string
  url: string
  state: StoryState
  kind: 'BUILD' | 'BUG' | 'EXPLORE'
  /** The open blockers of the story, as `#N`; empty when none. */
  blockers: Array<{ ref: string; number: number }>
  /** The hub's note for a held or blocked story (`held until 2026-11-13`), or why a ready story has not started; null when it has none. */
  note: string | null
  inCycle: boolean
}

export interface EpicLine {
  ref: string
  rank: number
  number: number
  url: string
  name: string
  percent: number
  closed: number
  open: number
  total: number
  /** Stories waiting on the owner. */
  waiting: number
  /** Width of the dark segment of the bar, in percent. */
  inkPct: number
  /** Width of the amber segment (stories waiting on the owner), in percent; 0 when none wait. */
  amberPct: number
  barTitle: string
  /** An epic at 90% or more: its percent is drawn bold. */
  nearlyDone: boolean
  stories: StoryLine[]
}

interface NeedsLine {
  ref: string
  number: number
  title: string
  /** The epic this story's answer closes (its last open story), or null. */
  closes: string | null
  percent: number
}

interface StartsLine {
  ref: string
  number: number
  title: string
  url: string
  epicName: string
  rank: number
}

export interface PriorityV2Model {
  epics: EpicLine[]
  openStories: number
  /** The number of the highest-ranked ready story: the one autostart takes next. */
  autostartNext: number | null
  needs: NeedsLine[]
  startsNext: StartsLine[]
}

/** `#N` of a ref (`owner/repo#N`). */
export const numberOf = (ref: string): string => `#${ref.slice(ref.lastIndexOf('#') + 1)}`

/** The epics a viewer sees: an epic with no open story has nothing to order. */
export const drawnEpics = (order: RepoOrder): RepoOrder['epics'] => order.epics.filter((e) => e.stories.length > 0)

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

export function priorityV2Model(view: OrderView, order: RepoOrder, owner: string): PriorityV2Model {
  const blockedBy = new Map(Object.entries(view.stories).filter(([, s]) => s.blockedBy.length > 0).map(([ref, s]) => [ref, s.blockedBy] as const))
  const inCycle = new Set(view.cycles.length > 0 ? view.cycles.flat() : cyclesOf(blockedBy).flat())
  const epics: EpicLine[] = drawnEpics(order).map((e, index) => {
    const epic = view.epics[e.epic]
    const stories: StoryLine[] = e.stories.flatMap((ref) => {
      const s = view.stories[ref]
      if (s === undefined) return []
      const kind: StoryLine['kind'] = s.labels.includes('bug') ? 'BUG' : epic?.phase === 'explore' ? 'EXPLORE' : 'BUILD'
      return [{ ref, number: s.number, title: s.title, url: s.url, state: s.state, kind, blockers: s.blockedBy.map((b) => ({ ref: b, number: Number(numberOf(b).slice(1)) })), note: s.note, inCycle: inCycle.has(ref) }]
    })
    const closed = epic?.closed.length ?? 0
    const open = stories.length
    const total = closed + open
    const waiting = stories.filter((s) => s.state === 'needs-you').length
    const closedPct = total === 0 ? 0 : (100 * closed) / total
    // An epic with an open story is never 100%: 199 of 200 rounds to 100, beside "1 LEFT". The amber minimum and the ink together stay inside the track.
    const cap = open > 0 ? MAX_OPEN_PERCENT : 100
    const percent = Math.min(cap, Math.round(closedPct))
    const amberPct = waiting === 0 || total === 0 ? 0 : Math.max(MIN_AMBER, (100 * waiting) / total)
    const inkPct = Math.min(closedPct, cap, 100 - amberPct)
    return {
      ref: e.epic,
      rank: index + 1,
      number: epic?.number ?? Number(numberOf(e.epic).slice(1)),
      url: epic?.url ?? '',
      name: epic === undefined ? numberOf(e.epic) : epicDisplayName(epic.title).name,
      percent,
      closed,
      open,
      total,
      waiting,
      inkPct: Math.round(inkPct * 10) / 10,
      amberPct: Math.round(amberPct * 10) / 10,
      barTitle: `${closed} of ${total} stories closed${waiting === 0 ? '' : `, ${waiting} waiting on ${owner}`}.`,
      nearlyDone: percent >= 90,
      stories,
    }
  })
  const all = epics.flatMap((e) => e.stories.map((s) => ({ s, e })))
  const ready = all.filter(({ s }) => s.state === 'ready')
  return {
    epics,
    openStories: all.length,
    autostartNext: ready[0]?.s.number ?? null,
    needs: all.filter(({ s }) => s.state === 'needs-you').map(({ s, e }) => ({ ref: s.ref, number: s.number, title: s.title, closes: e.open === 1 ? e.name : null, percent: e.percent })),
    startsNext: ready.slice(0, 3).map(({ s, e }) => ({ ref: s.ref, number: s.number, title: s.title, url: s.url, epicName: e.name, rank: e.rank })),
  }
}

/** The status line's text after the lead: epics, open stories, the story autostart takes, and the stories waiting on the owner. */
export function statusParts(model: PriorityV2Model): { epics: string; stories: string; next: number | null; waiting: string | null } {
  return { epics: plural(model.epics.length, 'epic', 'epics'), stories: plural(model.openStories, 'open story', 'open stories'), next: model.autostartNext, waiting: model.needs.length === 0 ? null : plural(model.needs.length, 'story needs', 'stories need') }
}
