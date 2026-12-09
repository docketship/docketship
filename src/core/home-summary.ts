// docketship#2957 (reqts/picker-home-redesign.md, piece 7): the one-line summary at the right of each home card (`Studio hot · 2 open`, `9 days left`, `5 answers · 2 bugs`).
// An empty string means the card has nothing to show and the home hides it.

/** `studio.local` becomes `Studio`. */
const machineName = (machine: string): string => {
  const first = machine.split('.')[0] ?? machine
  return first.charAt(0).toUpperCase() + first.slice(1)
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

/** System health: the hot machines by name (or `OK`), then the open slots across machines that report them. A slot is open when it is neither busy nor reserved for the owner. */
export function healthSummary(machines: ReadonlyArray<{ machine: string; state: 'ok' | 'hot'; slots: { total: number; busy: number; reserved: number } | null }>, down: readonly string[] = []): string {
  // The owner, 2026-11-25: a machine down leads the line, so the card never reads OK while one is gone.
  const gone = down.length === 0 ? null : `${down.map(machineName).join(', ')} down`
  if (machines.length === 0) return gone ?? ''
  const hot = machines.filter((m) => m.state === 'hot').map((m) => machineName(m.machine))
  const reporting = machines.flatMap((m) => (m.slots === null ? [] : [m.slots]))
  const open = reporting.reduce((sum, s) => sum + Math.max(0, s.total - s.busy - s.reserved), 0)
  const state = hot.length === 0 ? 'OK' : `${hot.join(', ')} hot`
  const up = reporting.length === 0 ? state : `${state} · ${open} open`
  return gone === null ? up : hot.length === 0 ? (reporting.length === 0 ? gone : `${gone} · ${open} open`) : `${gone} · ${up}`
}

/** Pace: the chips outside their normal (orange pace chips plus each CI chip), else `on pace`, else `learning` while no chip has a normal. */
export function paceSummary(chips: ReadonlyArray<{ state: 'ok' | 'off' | 'learning' }>, ciOff: number): string {
  if (chips.length === 0 && ciOff === 0) return ''
  // The owner, 2026-11-11: the count pills read `N of M off normal`; a flagged CI pill alone reads `N CI off normal`.
  const off = chips.filter((c) => c.state === 'off').length
  if (off > 0) return `${off} of ${chips.length} off normal`
  if (ciOff > 0) return `${ciOff} CI off normal`
  return chips.every((c) => c.state === 'learning') ? 'learning' : 'on pace'
}

/** Backlog: the days of work left at the current pace. */
export function backlogSummary(workLeft: { days: number | null; epics: number }): string {
  if (workLeft.days !== null) return `${plural(workLeft.days, 'day', 'days')} left`
  return workLeft.epics > 0 ? 'no pace yet' : ''
}

/** Needs you: the open questions, then the bugs past budget; a zero is left out. */
export function needsSummary(answers: number, bugs: number): string {
  return [answers > 0 ? plural(answers, 'answer', 'answers') : null, bugs > 0 ? plural(bugs, 'bug', 'bugs') : null].filter((part) => part !== null).join(' · ')
}

/** The home's Needs you card line: the rows waiting on the owner and the bugs past budget, else the open questions and the bugs (`needsSummary`). */
export function needsCardSummary(waiting: number, answers: number, bugs: number): string {
  if (waiting === 0) return needsSummary(answers, bugs)
  return `${waiting} waiting${bugs > 0 ? ` · ${plural(bugs, 'bug', 'bugs')}` : ''}`
}
