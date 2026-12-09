import type { EnvCi, EnvChip } from '../../../packages/hub/src/env-service.ts'
import { ownerName } from '../../core/owner.js'
import { minText, pctText } from '../../core/env-board.js'

// docketship#2951, reqts/picker-home-redesign.md piece 2: the environment state of the picker home, in three parts. The home (docketship#2957) puts each part in its own card:
// machines and slots in System health, the pace chips in Pace, work left in Backlog.

const signed = (value: number, unit: string): string => `${value > 0 ? '+' : ''}${value}${unit}`

/** The brief an orange pace chip hands to an Ask-why thread: the chip, the day, and the numbers it compares. */
function askWhyBrief(chip: EnvChip): string {
  return `${chip.label} changed by ${signed(chip.deltaPct ?? 0, '%')} on ${chip.day}: ${chip.today} against a 14-day median of ${chip.normal}. Find what changed and report back.`
}

/** The first message of an investigation thread: the request's brief, then what it looks for and what it rules out. */
export function investigateBrief(request: InvestigateRequest): string {
  return [request.detail, ...request.looksFor.map((l) => `Look for: ${l}`), ...request.rulesOut.map((l) => `Rule out: ${l}`)].join('\n')
}

/** The brief for a repo's CI chip: both weekly medians. */
function askWhyCiBrief(ci: EnvCi): string {
  return `${ci.repo} CI run time changed by ${signed(ci.deltaMin, ' min')}: median ${ci.thisWeekMin} min this week against ${ci.lastWeekMin} min last week. Find what changed and report back.`
}

/** What a Pace chip's tap asks to investigate: the confirmation's title and numbers, and the launch's key, text and brief. */
export interface InvestigateRequest {
  key: string
  title: string
  facts: string
  /** The differential: the number now, the normal it is measured against, and the change. */
  diff: { now: string; normal: string; change: string; up: boolean }
  /** What the thread looks for (+) and what it rules out (−). */
  looksFor: string[]
  rulesOut: string[]
  text: string
  detail: string
}

const looksFor = (): Record<string, { up: string[]; down: string[] }> => ({
  stories: { up: ['Merges that landed that day', 'Stories closed in bulk or by a cleanup'], down: ['Launches that failed or never started', 'Merges held by red checks or merge holds'] },
  epics: { up: ['Epics closed as their last story merged', 'Epics closed by hand or by a cleanup'], down: ['Epics stuck on one open story', 'Stories moved between epics'] },
  merges: { up: ['A batch of PRs that went green together', 'Auto-merge turned on for a repo'], down: ['Red checks on develop', 'Merge holds and PRs waiting on ' + ownerName()] },
})
const RULES_OUT = ['A change in how the number is counted', 'Duplicate or reopened issues', 'A day with missing data']

export function chipRequest(chip: EnvChip): InvestigateRequest {
  const delta = chip.deltaPct ?? 0
  const spike = delta > 0
  const name = chip.label.toLowerCase()
  const looks = looksFor()[chip.id] ?? { up: ['What added work that day'], down: ['What slowed work that day'] }
  return {
    key: `pace:${chip.id}:${chip.day}`,
    title: `Investigate the ${spike ? 'spike' : 'drop'} in ${name}?`,
    facts: `On ${chip.day}: ${chip.today} against a 14-day normal of ${chip.normal}, ${spike ? 'up' : 'down'} ${Math.abs(Math.round(delta))}%.`,
    diff: { now: `${chip.today} on ${chip.day}`, normal: `${chip.normal} normal (14-day median)`, change: pctText(delta), up: spike },
    looksFor: spike ? looks.up : looks.down,
    rulesOut: RULES_OUT,
    text: `${chip.label} ${spike ? 'spiked' : 'dropped'} ${Math.abs(Math.round(delta))}% on ${chip.day}`,
    detail: askWhyBrief(chip),
  }
}

export function ciRequest(ci: EnvCi): InvestigateRequest {
  return {
    key: `pace:ci:${ci.repo}:${ci.thisWeekMin}`,
    title: `Investigate the slower CI in ${ci.repo}?`,
    facts: `Median run ${ci.thisWeekMin} min this week against ${ci.lastWeekMin} min last week, up ${Math.abs(ci.deltaMin)} min.`,
    diff: { now: `${ci.thisWeekMin} min this week`, normal: `${ci.lastWeekMin} min last week`, change: minText(ci.deltaMin), up: true },
    looksFor: ['New or slower test files', 'Jobs that stopped caching', 'Retries and queue waits on the runners'],
    rulesOut: ['One unusually long run', 'A runner outage that has passed'],
    text: `${ci.repo} CI runs ${Math.abs(ci.deltaMin)} min slower this week`,
    detail: askWhyCiBrief(ci),
  }
}
