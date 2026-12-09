// STL-5: `docketship metrics paths` reads the row log's daily archive and reports story paths, loops and time in state. It writes nothing and calls no hub or GitHub.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { COMMANDS } from '../../src/cli/commands.js'
import { createRowCache, deriveRows } from '../../src/core/derive.js'
import type { IssueFacts, RepoPolicy, Row, Sources } from '../../src/core/model.js'
import { metricsMain, type MetricsDeps } from '../../src/cli/commands/metrics-paths-cli.js'
import { createRowLog } from '../../packages/hub/src/rows/row-log.js'
import { createJournal, createNodeJournalFiles } from '../../packages/hub/src/journal.js'
import { createJournalWriters } from '../../packages/hub/src/journal-writers.js'
import { createStoryBudget } from '../../src/budget/story-budget.js'
import { createNodeRowLogArchive, type ArchivedEntry } from '../../packages/hub/src/rows/row-log-archive.js'
import { createMemoryStateStore } from '../../src/state/memory-state-store.js'
import { testConfig } from '../helpers/config.js'
import { tmpDir } from '../helpers/tmp.js'
import { at as epicAt } from '../unit/epic-table/helpers.js'
import { at as storyAt, now as fixtureNow } from '../unit/story-table/helpers.js'

const MIN = 60_000
const T0 = Date.UTC(2026, 10, 18, 0, 0, 0)
const iso = (minutes: number): string => new Date(T0 + minutes * MIN).toISOString()

/** A row snapshot as the hub logs it: the fields the report ignores sit beside `state`. */
const snapshot = (state: string) => ({ section: 'active', need: 'none', label: state, actions: [], facts: 'ready', work: 'none', state, decidedBy: 'ready' })

/** A core transition entry `minutes` after T0 for `subject`; `from` null is the log's first look. `windowMin` is the observation window ending at the entry. */
function move(subject: string, minutes: number, from: string | null, to: string, windowMin: number | null = null, rowKind?: 'story' | 'epic'): ArchivedEntry {
  return {
    at: iso(minutes),
    subject,
    layer: 'core',
    kind: 'transition',
    host: 'host-a',
    entry: { before: from === null ? null : snapshot(from), after: { ...snapshot(to), ...(rowKind === undefined ? {} : { rowKind }) }, window: { since: windowMin === null ? null : iso(minutes - windowMin), until: iso(minutes) }, cause: [] },
  }
}

/** One subject's states, `stepMin` minutes apart, from `startMin`; the first is a first look. `rowKind` is what the entries record of the row's kind; entries from before STL-5 record none. */
const walk = (subject: string, states: readonly string[], stepMin = 10, startMin = 0, rowKind?: 'story' | 'epic'): ArchivedEntry[] => states.map((to, i) => move(subject, startMin + i * stepMin, i === 0 ? null : (states[i - 1] ?? null), to, null, rowKind))

/** An archive directory holding `entries`, written the way the hub writes them. */
async function archiveOf(entries: readonly ArchivedEntry[]): Promise<string> {
  const dir = join(tmpDir('metrics-paths-'), 'row-log-archive')
  const archive = createNodeRowLogArchive(dir, () => undefined)
  for (const entry of entries) await archive.append(entry)
  return dir
}

async function run(argv: string[], deps?: MetricsDeps) {
  const out: string[] = []
  const err: string[] = []
  const code = await metricsMain(argv, { out: (text) => out.push(text), err: (text) => err.push(text) }, deps)
  return { code, out: out.join('\n'), err: err.join('\n') }
}

interface Report {
  archive: string
  kind: string
  since: string | null
  until: string | null
  repo: string | null
  subjects: number
  visits: number
  sameState: number
  skipped: number
  unclassified: number
  kindFromStateNames: number
  kindFromStateNamesSubjects: string[]
  completed: number
  open: number
  pathCount: number
  waitClasses: Array<{ waitClass: string; visits: number; totalMs: number; share: number }>
  timingError: { n: number; medianMs: number | null; p90Ms: number | null }
  states: Array<{ state: string; waitClass: string | null; visits: number; loops: number; finished: number; medianMs: number | null; p90Ms: number | null; totalMs: number; threadHours: number | null; ciMinutes: number | null }>
  paths: Array<{ path: string[]; subjects: number; completed: number; open: number; medianMs: number | null; p90Ms: number | null; loops: number; meanThreadHours: number | null; meanCiMinutes: number | null }>
  totals: { threadHours: number | null; ciMinutes: number | null }
  unattributed: { ciMinutes: number | null; checks: number; noStory: { checks: number; ciMinutes: number | null }; noVisit: { checks: number; ciMinutes: number | null } }
  journal: { dir: string | null; runs: number; openRuns: number; endsWithoutStart: number }
  ci: { checks: number; duplicates: number; skipped: number }
  live: { hub: string | null; events: number; error: string | null }
}

async function report(argv: string[], deps?: MetricsDeps): Promise<Report> {
  const result = await run([...argv, '--json'], deps)
  expect(result.code, result.err).toBe(0)
  const parsed: Report = JSON.parse(result.out)
  return parsed
}

/** The lines under the heading that starts with `title`, up to the next blank line. */
function sectionOf(text: string, title: string): string[] {
  const lines = text.split('\n')
  const start = lines.findIndex((line) => line.startsWith(title))
  if (start < 0) throw new Error(`no heading "${title}" in:\n${text}`)
  const end = lines.findIndex((line, i) => i > start && line.trim() === '')
  return lines.slice(start + 1, end < 0 ? undefined : end)
}

/** The cells of the first line in `lines` that holds `needle`, split on runs of two spaces. */
function cellsOf(lines: readonly string[], needle: string): string[] {
  const line = lines.find((candidate) => candidate.includes(needle))
  if (line === undefined) throw new Error(`no line holds "${needle}" in:\n${lines.join('\n')}`)
  return line.trim().split(/\s{2,}/)
}

describe('docketship metrics paths: counting', () => {
  it('counts each state\'s visits as the transition entries whose after.state is that state, and ignores other entries', async () => {
    const entries: ArchivedEntry[] = [
      ...walk('o/r#1', ['Ready', 'Answer', 'Ready', 'InReview', 'ClosedDone']),
      ...walk('o/r#2', ['Define', 'Ready', 'Answer', 'Ready']),
      ...walk('o/r#3', ['Ready', 'ClosedDropped']),
      // Not story transitions: an action attempt, an automation attempt, a PR row, and a core entry with no state name.
      { at: iso(5), subject: 'o/r#1', layer: 'action', kind: 'attempt', host: 'host-a', entry: { op: 'start', outcome: 'accepted' } },
      { at: iso(6), subject: 'o/r#1', layer: 'automation', kind: 'attempt', host: 'host-a', entry: { rule: 'nudge', outcome: 'sent' } },
      ...walk('pr:o/r#40', ['Checking', 'Mergeable']),
      { at: iso(7), subject: 'o/r#9', layer: 'core', kind: 'transition', host: 'host-a', entry: { before: null, after: { section: 'active', label: 'Working' } } },
    ]
    const expected: Record<string, number> = {}
    for (const entry of entries) {
      if (entry.layer !== 'core' || entry.kind !== 'transition' || entry.subject.startsWith('pr:')) continue
      const after = entry.entry.after
      const state = typeof after === 'object' && after !== null && 'state' in after && typeof after.state === 'string' ? after.state : null
      if (state !== null) expected[state] = (expected[state] ?? 0) + 1
    }
    const result = await report(['paths', '--archive', await archiveOf(entries)])
    expect(Object.fromEntries(result.states.map((s) => [s.state, s.visits]))).toEqual(expected)
    expect(result.subjects).toBe(3)
    expect(result.skipped).toBe(1)
  })

  it('counts a story that goes Ready, Answer, Ready, Answer as one loop on each of Ready and Answer', async () => {
    const result = await report(['paths', '--archive', await archiveOf(walk('o/r#1', ['Ready', 'Answer', 'Ready', 'Answer']))])
    expect(result.states.find((s) => s.state === 'Ready')).toMatchObject({ visits: 2, loops: 1 })
    expect(result.states.find((s) => s.state === 'Answer')).toMatchObject({ visits: 2, loops: 1 })
    expect(result.paths).toEqual([expect.objectContaining({ path: ['Ready', 'Answer', 'Ready', 'Answer'], loops: 2, open: 1, completed: 0 })])
  })

  it('leaves out an entry that kept the story\'s state, as a label change in Ready does', async () => {
    const entries = [move('o/r#1', 0, null, 'Ready'), move('o/r#1', 5, 'Ready', 'Ready'), move('o/r#1', 10, 'Ready', 'Answer')]
    const result = await report(['paths', '--archive', await archiveOf(entries)])
    expect(result).toMatchObject({ visits: 2, sameState: 1 })
    expect(result.states.find((s) => s.state === 'Ready')).toMatchObject({ visits: 1, loops: 0, medianMs: 10 * MIN })
  })

  it('reports the observation windows as the timing error', async () => {
    const entries = Array.from({ length: 10 }, (_, i) => move(`o/r#${i + 1}`, 100, null, 'Ready', i + 1))
    const result = await report(['paths', '--archive', await archiveOf(entries)])
    expect(result.timingError).toEqual({ n: 10, medianMs: 5.5 * MIN, p90Ms: 9 * MIN })
  })
})

describe('docketship metrics paths: filters', () => {
  const entries = [
    // Two days: o/r#1 finishes on the 18th, o/r#2 starts on the 19th.
    ...walk('o/r#1', ['Ready', 'ClosedDone'], 60, 0),
    ...walk('o/r#2', ['Define', 'Ready'], 60, 24 * 60),
    ...walk('x/y#3', ['Ready', 'Answer'], 60, 24 * 60 + 30),
    // An epic: a state only the epic machine has.
    ...walk('o/r#50', ['Ready', 'Proposed', 'Verify'], 60, 0),
  ]

  it('--since leaves out entries before it and starts each path at the first entry it keeps', async () => {
    const result = await report(['paths', '--archive', await archiveOf(entries), '--since', iso(24 * 60)])
    expect(result.since).toBe(iso(24 * 60))
    expect(result.subjects).toBe(2)
    expect(result.paths.map((p) => p.path.join('>')).sort()).toEqual(['Define>Ready', 'Ready>Answer'])
  })

  it('--until leaves out entries at or after it', async () => {
    const result = await report(['paths', '--archive', await archiveOf(entries), '--until', iso(24 * 60)])
    expect(result.paths.map((p) => p.path.join('>'))).toEqual(['Ready>ClosedDone'])
  })

  it('--repo keeps one repo\'s stories, matching letter case loosely', async () => {
    const result = await report(['paths', '--archive', await archiveOf(entries), '--repo', 'X/Y'])
    expect(result.repo).toBe('X/Y')
    expect(result.paths.map((p) => p.path.join('>'))).toEqual(['Ready>Answer'])
  })

  it('--kind story is the default and leaves out an epic; --kind epic keeps only the epic', async () => {
    const archive = await archiveOf(entries)
    const stories = await report(['paths', '--archive', archive])
    expect(stories.kind).toBe('story')
    expect(stories.paths.map((p) => p.path.join('>')).sort()).toEqual(['Define>Ready', 'Ready>Answer', 'Ready>ClosedDone'])
    const epics = await report(['paths', '--archive', archive, '--kind', 'epic'])
    expect(epics.kind).toBe('epic')
    expect(epics.paths.map((p) => p.path.join('>'))).toEqual(['Ready>Proposed>Verify'])
  })

  it('--top cuts the path list and says how many paths there were', async () => {
    const result = await report(['paths', '--archive', await archiveOf(entries), '--top', '1'])
    expect(result.paths).toHaveLength(1)
    expect(result.pathCount).toBe(3)
  })
})

describe('docketship metrics paths: the row kind the log records (STL-5)', () => {
  // Both subjects visit Ready, Answer and ClosedDone only: names the story machine and the epic machine share.
  const SHARED = ['Ready', 'Answer', 'ClosedDone']
  const recorded = [...walk('o/r#5', SHARED, 10, 0, 'story'), ...walk('o/r#9', SHARED, 10, 0, 'epic')]
  const unrecorded = [...walk('o/r#5', SHARED), ...walk('o/r#9', SHARED)]

  it('counts an epic that visited only shared states under --kind epic when its entries carry the row kind, and not under --kind story', async () => {
    const archive = await archiveOf(recorded)
    const epics = await report(['paths', '--archive', archive, '--kind', 'epic'])
    expect(epics).toMatchObject({ subjects: 1, visits: 3, unclassified: 0, kindFromStateNames: 0 })
    const stories = await report(['paths', '--archive', archive])
    expect(stories).toMatchObject({ subjects: 1, visits: 3, unclassified: 0, kindFromStateNames: 0 })
  })

  it('counts that epic under --kind story when its entries carry no row kind, and finds nothing under --kind epic', async () => {
    const archive = await archiveOf(unrecorded)
    const stories = await report(['paths', '--archive', archive])
    expect(stories).toMatchObject({ subjects: 2, visits: 6, kindFromStateNames: 2 })
    const epics = await report(['paths', '--archive', archive, '--kind', 'epic'])
    expect(epics).toMatchObject({ subjects: 0, visits: 0 })
  })

  it('reads the recorded kind of a subject whose earlier entries predate the field', async () => {
    const entries = [move('o/r#9', 0, null, 'Ready'), move('o/r#9', 10, 'Ready', 'Answer', null, 'epic')]
    const epics = await report(['paths', '--archive', await archiveOf(entries), '--kind', 'epic'])
    expect(epics).toMatchObject({ subjects: 1, visits: 2, kindFromStateNames: 0 })
  })

  it('leaves out a subject whose entries record both kinds and counts it as unclassified', async () => {
    const entries = [move('o/r#7', 0, null, 'Ready', null, 'story'), move('o/r#7', 10, 'Ready', 'Answer', null, 'epic')]
    const archive = await archiveOf(entries)
    expect(await report(['paths', '--archive', archive])).toMatchObject({ subjects: 0, unclassified: 1 })
    expect(await report(['paths', '--archive', archive, '--kind', 'epic'])).toMatchObject({ subjects: 0, unclassified: 1 })
  })

  // STL-13: a snapshot saved before STL-5 carries no row kind; another entry of the same subject may, even when --since/--until leave that entry out or it has no state name to read.
  it('takes the kind from an entry of the subject that --since leaves out', async () => {
    const entries = [move('o/r#9', 0, null, 'Ready', null, 'epic'), move('o/r#9', 120, 'Ready', 'Answer'), move('o/r#9', 130, 'Answer', 'ClosedDone')]
    const archive = await archiveOf(entries)
    expect(await report(['paths', '--archive', archive, '--since', iso(60), '--kind', 'epic'])).toMatchObject({ subjects: 1, visits: 2, kindFromStateNames: 0, kindFromStateNamesSubjects: [] })
    expect(await report(['paths', '--archive', archive, '--since', iso(60)])).toMatchObject({ subjects: 0 })
  })

  it('takes the kind from an entry of the subject that has no state name to read', async () => {
    const stateless: ArchivedEntry = { at: iso(5), subject: 'o/r#9', layer: 'core', kind: 'transition', host: 'host-a', entry: { before: null, after: { rowKind: 'epic' } } }
    const archive = await archiveOf([move('o/r#9', 0, null, 'Ready'), stateless, move('o/r#9', 10, 'Ready', 'Answer')])
    expect(await report(['paths', '--archive', archive, '--kind', 'epic'])).toMatchObject({ subjects: 1, visits: 2, skipped: 1, kindFromStateNames: 0 })
  })

  it('names each subject whose kind no entry records, in the JSON and in the text footer', async () => {
    const archive = await archiveOf(unrecorded)
    expect(await report(['paths', '--archive', archive])).toMatchObject({ kindFromStateNames: 2, kindFromStateNamesSubjects: ['o/r#5', 'o/r#9'] })
    const result = await run(['paths', '--archive', archive])
    expect(result.out).toContain('o/r#5')
    expect(result.out).toContain('o/r#9')
  })

  it('says in the text footer that the kind is the recorded one when every entry carries it', async () => {
    const result = await run(['paths', '--archive', await archiveOf(recorded)])
    expect(result.out).toContain('Story or epic is read from the row kind each entry records.')
    expect(result.out).not.toContain('no recorded row kind')
  })

  it('says in the text footer how many subjects had their kind read from state names, and what that gets wrong', async () => {
    const result = await run(['paths', '--archive', await archiveOf(unrecorded)])
    expect(result.out).toContain('except for 2 subjects with no recorded row kind')
    expect(result.out).toContain('an epic that never reached Proposed or Verify counts as a story')
  })
})

describe('docketship metrics paths: text report', () => {
  /** Twelve two-step paths from Ready; path k has 12 - k stories, each closing or moving 90 minutes after its first look. */
  const SECOND = ['InReview', 'ClosedDone', 'ClosedDropped', 'ClosedItems', 'Define', 'Repro', 'Review', 'Answer', 'Approve', 'Stopped', 'DoneClaimed', 'Blocked']
  const entries = SECOND.flatMap((second, k) => Array.from({ length: 12 - k }, (_, n) => walk(`o/r#${k * 100 + n + 1}`, ['Ready', second], 90)).flat())

  it('lists the ten most common paths with count, median time and loops, and leaves the rest out', async () => {
    const result = await run(['paths', '--archive', await archiveOf(entries)])
    expect(result.code).toBe(0)
    expect(result.err).toBe('')
    const paths = sectionOf(result.out, 'Top 10 paths of 12')
    expect(paths).toHaveLength(1 + 10)
    expect(cellsOf(paths, 'count')).toEqual(['count', 'done', 'median', 'p90', 'loops', 'path'])
    expect(cellsOf(paths, 'Ready > InReview')).toEqual(['12', '0', '-', '-', '0', 'Ready > InReview'])
    // A path that ends closed reports its clock time from first look to close: 90 minutes.
    expect(cellsOf(paths, 'Ready > ClosedDone')).toEqual(['11', '11', '1h 30m', '1h 30m', '0', 'Ready > ClosedDone'])
    for (const second of SECOND.slice(0, 10)) expect(paths.join('\n')).toContain(`Ready > ${second}`)
    for (const second of SECOND.slice(10)) expect(result.out).not.toContain(`Ready > ${second}`)
  })

  it('shows the state table, the wait-class split, the timing error and the footer', async () => {
    const withWindow = [move('o/r#1', 0, null, 'Ready', 3), move('o/r#1', 120, 'Ready', 'Answer', 7), move('o/r#1', 180, 'Answer', 'ClosedDone', 5)]
    const result = await run(['paths', '--archive', await archiveOf(withWindow)])
    expect(result.out).toContain('1 story: 1 completed, 0 open. 3 visits.')
    // Ready 120m (machine), Answer 60m (owner): 66.7% and 33.3% of 180m.
    const states = sectionOf(result.out, 'States')
    expect(cellsOf(states, 'state')).toEqual(['state', 'class', 'visits', 'loops', 'finished', 'median', 'p90', 'total'])
    expect(cellsOf(states, 'Ready')).toEqual(['Ready', 'machine', '1', '0', '1', '2h 0m', '2h 0m', '2h 0m'])
    expect(cellsOf(states, 'Answer')).toEqual(['Answer', 'owner', '1', '0', '1', '1h 0m', '1h 0m', '1h 0m'])
    const classes = sectionOf(result.out, 'Wait classes')
    expect(cellsOf(classes, 'machine')).toEqual(['machine', '1', '2h 0m', '66.7%'])
    expect(cellsOf(classes, 'owner')).toEqual(['owner', '1', '1h 0m', '33.3%'])
    expect(result.out).toContain('Timing error: median 5m, p90 7m (3 state changes with a known window)')
    expect(result.out).toContain('Paths start at the first state the archive shows')
  })
})

describe('docketship metrics paths: no data', () => {
  it('prints one clear line and exits 0 when the archive directory does not exist, and creates nothing', async () => {
    const dir = join(tmpDir('metrics-paths-'), 'no-such-archive')
    const result = await run(['paths', '--archive', dir])
    expect(result.code).toBe(0)
    expect(result.out).toBe(`No row log archive at ${dir}: the directory does not exist.`)
    expect(existsSync(dir)).toBe(false)
  })

  it('prints one clear line and exits 0 for an empty archive directory', async () => {
    const dir = tmpDir('metrics-paths-')
    const result = await run(['paths', '--archive', dir])
    expect(result.code).toBe(0)
    expect(result.out).toBe(`No story transitions found in ${dir}.`)
  })

  it('names the filters when they leave nothing', async () => {
    const result = await run(['paths', '--archive', await archiveOf(walk('o/r#1', ['Ready', 'Answer'])), '--repo', 'nobody/nothing', '--since', iso(0)])
    expect(result.code).toBe(0)
    expect(result.out).toContain('No story transitions found in')
    expect(result.out).toContain('repo nobody/nothing')
    expect(result.out).toContain(`since ${iso(0)}`)
  })

  it('prints a JSON object with zero counts for an empty archive under --json', async () => {
    const result = await report(['paths', '--archive', join(tmpDir('metrics-paths-'), 'missing')])
    expect(result).toMatchObject({ subjects: 0, visits: 0, completed: 0, open: 0, pathCount: 0, paths: [], states: [] })
  })
})

// STL-6: thread hours and CI minutes per state. Hours come from the hub journal's `budget.run-start` and `budget.run-end` events, minutes from the archive's `ci` check entries.
describe('docketship metrics paths: thread hours and CI minutes', () => {
  /** One day file per UTC day, holding the budget run events as the journal writes them (`output` is the run's thread and ordinal). */
  function journalOf(events: ReadonlyArray<{ kind: 'start' | 'end'; story: string; minutes: number; threadId?: string; ordinal?: number; eventThreadId?: string }>): string {
    const dir = join(tmpDir('metrics-paths-journal-'), 'hub-journal')
    mkdirSync(dir, { recursive: true })
    const days = new Map<string, string[]>()
    events.forEach((e, i) => {
      const at = iso(e.minutes)
      const line = JSON.stringify({ eventId: `ev-${i}`, causeId: `ev-${i}`, threadId: e.eventThreadId ?? e.threadId ?? 't1', subject: e.story, kind: `budget.run-${e.kind}`, source: 'budget', at, durationMs: 0, inputs: {}, output: { threadId: e.threadId ?? 't1', ordinal: e.ordinal ?? 1 }, outcome: 'recorded' })
      days.set(at.slice(0, 10), [...(days.get(at.slice(0, 10)) ?? []), line])
    })
    for (const [day, lines] of days) writeFileSync(join(dir, `${day}.jsonl`), `${lines.join('\n')}\n`)
    return dir
  }
  /** A completed check entry as the hub writes it: `closes` are the stories its PR closed when the delivery arrived. */
  const checkEntry = (completedMin: number, durationMin: number, closes: string[], over: { subject?: string; deliveryId?: string } = {}): ArchivedEntry => ({
    at: iso(completedMin),
    subject: over.subject ?? 'pr:o/r#40',
    layer: 'ci',
    kind: 'check',
    host: 'host-a',
    entry: { name: 'build', startedAt: iso(completedMin - durationMin), completedAt: iso(completedMin), conclusion: 'success', durationMs: durationMin * MIN, deliveryId: over.deliveryId ?? `delivery-${completedMin}-${closes.join('+')}`, closes },
  })
  /** Story 1: Ready 0-60, InReview 60-120, closed at 120. */
  const life = (subject = 'o/r#1', rowKind?: 'story' | 'epic'): ArchivedEntry[] => walk(subject, ['Ready', 'InReview', 'ClosedDone'], 60, 0, rowKind)

  it('shows thread hours and CI minutes for each state, with a total, in the text report', async () => {
    const archive = await archiveOf([...life(), checkEntry(20, 4, ['o/r#1']), checkEntry(100, 6, ['o/r#1'])])
    const journal = journalOf([{ kind: 'start', story: 'story:o/r#1', minutes: 30 }, { kind: 'end', story: 'story:o/r#1', minutes: 90 }])
    const result = await run(['paths', '--archive', archive, '--journal', journal])
    expect(result.code).toBe(0)
    expect(result.err).toBe('')
    const table = sectionOf(result.out, 'Thread hours and CI minutes per state')
    expect(cellsOf(table, 'state')).toEqual(['state', 'thread hours', 'CI minutes'])
    expect(cellsOf(table, 'Ready')).toEqual(['Ready', '0.50', '4.0'])
    expect(cellsOf(table, 'InReview')).toEqual(['InReview', '0.50', '6.0'])
    expect(cellsOf(table, 'ClosedDone')).toEqual(['ClosedDone', '0.00', '0.0'])
    expect(cellsOf(table, 'total')).toEqual(['total', '1.00', '10.0'])
  })

  it('shows the mean thread hours and CI minutes of the stories that completed each path', async () => {
    const archive = await archiveOf([...life('o/r#1'), ...life('o/r#2'), ...walk('o/r#3', ['Ready', 'Answer'], 60), checkEntry(30, 10, ['o/r#1']), checkEntry(90, 20, ['o/r#2'])])
    const journal = journalOf([
      { kind: 'start', story: 'story:o/r#1', minutes: 0, threadId: 'a' }, { kind: 'end', story: 'story:o/r#1', minutes: 60, threadId: 'a' },
      { kind: 'start', story: 'story:o/r#2', minutes: 0, threadId: 'b' }, { kind: 'end', story: 'story:o/r#2', minutes: 180, threadId: 'b' },
      { kind: 'start', story: 'story:o/r#3', minutes: 0, threadId: 'c' }, { kind: 'end', story: 'story:o/r#3', minutes: 600, threadId: 'c' },
    ])
    const result = await run(['paths', '--archive', archive, '--journal', journal])
    const means = sectionOf(result.out, 'Mean per completed story')
    expect(cellsOf(means, 'done')).toEqual(['done', 'thread hours', 'CI minutes', 'path'])
    // Stories 1 and 2 completed Ready > InReview > ClosedDone with 1 h and 3 h, and 10 and 20 minutes; story 3 is open on another path.
    expect(cellsOf(means, 'Ready > InReview > ClosedDone')).toEqual(['2', '2.00', '15.0', 'Ready > InReview > ClosedDone'])
    expect(cellsOf(means, 'Ready > Answer')).toEqual(['0', '-', '-', 'Ready > Answer'])
  })

  it('puts the same numbers in --json: per state, per path, totals and the unattributed minutes', async () => {
    const archive = await archiveOf([...life(), checkEntry(20, 4, ['o/r#1']), checkEntry(100, 6, ['o/r#1']), checkEntry(50, 7.5, [])])
    const journal = journalOf([{ kind: 'start', story: 'story:o/r#1', minutes: 30 }, { kind: 'end', story: 'story:o/r#1', minutes: 90 }])
    const result = await report(['paths', '--archive', archive, '--journal', journal])
    expect(result.states.find((s) => s.state === 'Ready')).toMatchObject({ threadHours: 0.5, ciMinutes: 4 })
    expect(result.states.find((s) => s.state === 'InReview')).toMatchObject({ threadHours: 0.5, ciMinutes: 6 })
    expect(result.paths).toEqual([expect.objectContaining({ path: ['Ready', 'InReview', 'ClosedDone'], completed: 1, meanThreadHours: 1, meanCiMinutes: 10 })])
    expect(result.totals).toEqual({ threadHours: 1, ciMinutes: 10 })
    expect(result.unattributed).toEqual({ ciMinutes: 7.5, checks: 1, noStory: { checks: 1, ciMinutes: 7.5 }, noVisit: { checks: 0, ciMinutes: 0 } })
    expect(result.journal).toEqual({ dir: journal, runs: 1, openRuns: 0, endsWithoutStart: 0 })
    expect(result.ci).toEqual({ checks: 3, duplicates: 0, skipped: 0 })
  })

  it('prints the unattributed CI minutes on their own line, apart from the states', async () => {
    // One check names no story; one names a story the archive shows nothing of; the third completes before story 1 is first seen.
    const archive = await archiveOf([...walk('o/r#1', ['Ready'], 10, 50), checkEntry(60, 3, []), checkEntry(60, 2, ['o/r#99']), checkEntry(10, 2.5, ['o/r#1']), checkEntry(70, 1, ['o/r#1'])])
    const result = await run(['paths', '--archive', archive])
    expect(result.out).toContain('Unattributed CI minutes: 7.5 in 3 checks (1 names no story, 2 name a story with no state at the check\'s completion time)')
    const table = sectionOf(result.out, 'Thread hours and CI minutes per state')
    expect(cellsOf(table, 'Ready')).toEqual(['Ready', '-', '1.0'])
    expect(cellsOf(table, 'total')).toEqual(['total', '-', '1.0'])
  })

  it('reads thread hours as - when no journal is given, and says to pass --journal', async () => {
    const result = await run(['paths', '--archive', await archiveOf([...life(), checkEntry(20, 4, ['o/r#1'])])])
    const table = sectionOf(result.out, 'Thread hours and CI minutes per state')
    expect(cellsOf(table, 'Ready')).toEqual(['Ready', '-', '4.0'])
    expect(result.out).toContain('Thread hours: no budget run events read (pass --journal <dir>); shown as -.')
    const json = await report(['paths', '--archive', await archiveOf(life())])
    expect(json.journal).toEqual({ dir: null, runs: 0, openRuns: 0, endsWithoutStart: 0 })
    expect(json.totals).toEqual({ threadHours: null, ciMinutes: null })
    expect(json.states.every((s) => s.threadHours === null && s.ciMinutes === null)).toBe(true)
  })

  it('reads CI minutes and thread hours as - when the journal directory is missing or the archive holds no check entry', async () => {
    const result = await run(['paths', '--archive', await archiveOf(life()), '--journal', join(tmpDir('metrics-paths-journal-'), 'missing')])
    expect(result.code).toBe(0)
    const table = sectionOf(result.out, 'Thread hours and CI minutes per state')
    expect(cellsOf(table, 'Ready')).toEqual(['Ready', '-', '-'])
    expect(result.out).toContain('CI minutes: no check entries in the archive range; shown as -.')
    expect(result.out).toContain('Unattributed CI minutes: -')
  })

  it('counts a run that has a start and no end as open, with no hours', async () => {
    const journal = journalOf([{ kind: 'start', story: 'story:o/r#1', minutes: 10, ordinal: 1 }, { kind: 'start', story: 'story:o/r#1', minutes: 20, ordinal: 2 }, { kind: 'end', story: 'story:o/r#1', minutes: 40, ordinal: 2 }, { kind: 'end', story: 'story:o/r#1', minutes: 50, ordinal: 7 }])
    const result = await report(['paths', '--archive', await archiveOf(life()), '--journal', journal])
    expect(result.journal).toEqual({ dir: journal, runs: 1, openRuns: 1, endsWithoutStart: 1 })
    expect(result.totals.threadHours).toBeCloseTo(20 / 60, 9)
  })

  it('makes a story\'s per-state thread hours sum to its paired runs clipped to the observed range: its first visit and --until', async () => {
    // Story 1's visits start at minute 0. Run a goes -30 to 40 and run b 100 to 400; the paired hours inside [0, 300] are 40 + 200 minutes.
    const journal = journalOf([
      { kind: 'start', story: 'story:o/r#1', minutes: -30, threadId: 'a' }, { kind: 'end', story: 'story:o/r#1', minutes: 40, threadId: 'a' },
      { kind: 'start', story: 'story:o/r#1', minutes: 100, threadId: 'b' }, { kind: 'end', story: 'story:o/r#1', minutes: 400, threadId: 'b' },
    ])
    const archive = await archiveOf(life())
    const clipped = await report(['paths', '--archive', archive, '--journal', journal, '--until', iso(300)])
    expect(clipped.states.reduce((sum, s) => sum + (s.threadHours ?? 0), 0)).toBeCloseTo(240 / 60, 9)
    expect(clipped.totals.threadHours).toBeCloseTo(240 / 60, 9)
    // With no --until the range ends at the newest time the data shows (the end of run b), and 340 minutes fall inside it.
    const whole = await report(['paths', '--archive', archive, '--journal', journal])
    expect(whole.totals.threadHours).toBeCloseTo(340 / 60, 9)
  })

  it('leaves out of its report the checks of a PR that closes only a story of another repo or another kind, and counts the checks of its own', async () => {
    const archive = await archiveOf([...life('o/r#1'), ...life('x/y#1'), ...life('o/r#9', 'epic'), checkEntry(30, 5, ['o/r#1']), checkEntry(30, 6, ['x/y#1'], { subject: 'pr:x/y#2' }), checkEntry(30, 7, ['o/r#9'])])
    const stories = await report(['paths', '--archive', archive, '--repo', 'o/r'])
    expect(stories.totals.ciMinutes).toBe(5)
    expect(stories.unattributed.ciMinutes).toBe(0)
    const epics = await report(['paths', '--archive', archive, '--repo', 'o/r', '--kind', 'epic'])
    expect(epics.totals.ciMinutes).toBe(7)
  })

  it('counts a check delivery that the archive holds twice once', async () => {
    const twice = checkEntry(30, 5, ['o/r#1'], { deliveryId: 'delivery-x' })
    const result = await report(['paths', '--archive', await archiveOf([...life(), twice, twice, checkEntry(40, 3, ['o/r#1'], { deliveryId: 'delivery-y' })])])
    expect(result.totals.ciMinutes).toBe(8)
    expect(result.ci).toEqual({ checks: 2, duplicates: 1, skipped: 0 })
  })

  it('skips a ci entry that has no duration or sits under a subject that is not a PR or a repo, and counts it', async () => {
    const bad: ArchivedEntry[] = [
      { ...checkEntry(30, 5, ['o/r#1']), entry: { name: 'build', closes: [] } },
      checkEntry(30, 5, ['o/r#1'], { subject: 'o/r#1', deliveryId: 'd-bad-subject' }),
    ]
    const result = await report(['paths', '--archive', await archiveOf([...life(), ...bad, checkEntry(40, 3, ['o/r#1'], { deliveryId: 'd-good' })])])
    expect(result.ci).toEqual({ checks: 1, duplicates: 0, skipped: 2 })
    expect(result.totals.ciMinutes).toBe(3)
  })

  it('pairs the runs of two threads of one story by the thread and ordinal in each event\'s output, as the hub writes the story\'s own thread id on the event itself', async () => {
    // Both threads run their ordinal 1; every event carries the story's thread id (`eventThreadId`), so only `output` tells the runs apart.
    const both = { eventThreadId: 'story-thread' }
    const journal = journalOf([
      { kind: 'start', story: 'story:o/r#1', minutes: 0, threadId: 'a', ...both }, { kind: 'start', story: 'story:o/r#1', minutes: 0, threadId: 'b', ...both },
      { kind: 'end', story: 'story:o/r#1', minutes: 60, threadId: 'a', ...both }, { kind: 'end', story: 'story:o/r#1', minutes: 180, threadId: 'b', ...both },
    ])
    const result = await report(['paths', '--archive', await archiveOf(life()), '--journal', journal])
    expect(result.journal).toMatchObject({ runs: 2, openRuns: 0 })
    expect(result.totals.threadHours).toBe(4)
  })

  it('skips a budget run event whose output names no thread or ordinal, and warns', async () => {
    const journal = journalOf([{ kind: 'start', story: 'story:o/r#1', minutes: 10 }, { kind: 'end', story: 'story:o/r#1', minutes: 40 }])
    const day = readdirSync(journal)[0] ?? ''
    const noOutput = JSON.stringify({ eventId: 'bad', causeId: 'bad', threadId: 't1', subject: 'story:o/r#1', kind: 'budget.run-end', source: 'budget', at: iso(50), durationMs: 0, inputs: {}, output: {}, outcome: 'recorded' })
    writeFileSync(join(journal, day), `${readFileSync(join(journal, day), 'utf8')}${noOutput}\n`)
    const result = await run(['paths', '--archive', await archiveOf(life()), '--journal', journal])
    expect(result.err).toContain(`${day}: 1 line is not a budget run event and was skipped`)
    expect(result.out).toContain('Thread hours: 1 paired run')
  })

  it('warns on stderr about a journal line it could not read, and reports the rest', async () => {
    const journal = journalOf([{ kind: 'start', story: 'story:o/r#1', minutes: 10 }, { kind: 'end', story: 'story:o/r#1', minutes: 40 }])
    const day = readdirSync(journal)[0] ?? ''
    writeFileSync(join(journal, day), `${readFileSync(join(journal, day), 'utf8')}{"eventId":"x","kind":"budget.run-start","at":"2026-11-18T0`)
    const result = await run(['paths', '--archive', await archiveOf(life()), '--journal', journal])
    expect(result.code).toBe(0)
    expect(result.err).toContain(`${day}: 1 line is not a budget run event and was skipped`)
    expect(result.out).toContain('Thread hours: 1 paired run')
  })

  // STL-13: the hub writes a day file only when the UTC day ends, so today's run events are not in the files. The CLI asks the running hub's journal service (`GET /api/journal`) for them.
  describe('today\'s run events from the running hub', () => {
    const runLine = (kind: 'start' | 'end', story: string, minutes: number, id: string) => ({ eventId: id, causeId: id, threadId: 't1', subject: story, kind: `budget.run-${kind}`, source: 'budget', at: iso(minutes), durationMs: 0, inputs: {}, output: { threadId: 't1', ordinal: 1 }, outcome: 'recorded' })
    interface FakeHub { deps: MetricsDeps; urls: string[]; auth: string[] }
    /** A hub that answers `GET /api/journal?rule=<kind>&format=jsonl` with the lines of `lines` whose kind equals the rule, as the journal service does. */
    function fakeHub(lines: Array<ReturnType<typeof runLine>>, status = 200): FakeHub {
      const urls: string[] = []
      const auth: string[] = []
      const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input))
        urls.push(`${url.pathname}${url.search}`)
        auth.push(new Headers(init?.headers).get('authorization') ?? '')
        if (status !== 200) return new Response('no', { status })
        const rule = url.searchParams.get('rule')
        return new Response(lines.filter((line) => line.kind === rule).map((line) => JSON.stringify(line)).join('\n'))
      }) as typeof fetch
      return { deps: { hub: { url: 'http://hub.test/', token: 'tok' }, fetch: fetcher }, urls, auth }
    }

    it('counts a run whose start and end are only in the hub\'s journal, reading both kinds with the hub token', async () => {
      const hub = fakeHub([runLine('start', 'story:o/r#1', 30, 'live-1'), runLine('end', 'story:o/r#1', 90, 'live-2')])
      const archive = await archiveOf(life())
      const without = await report(['paths', '--archive', archive, '--journal', journalOf([])])
      expect(without.journal).toMatchObject({ runs: 0 })
      const result = await report(['paths', '--archive', archive, '--journal', journalOf([])], hub.deps)
      expect(result.journal).toMatchObject({ runs: 1, openRuns: 0, endsWithoutStart: 0 })
      expect(result.live).toEqual({ hub: 'http://hub.test', events: 2, error: null })
      expect(result.totals.threadHours).toBe(1)
      expect(hub.urls.map((url) => url.split('&')[0])).toEqual(['/api/journal?rule=budget.run-start', '/api/journal?rule=budget.run-end'])
      expect(hub.urls.every((url) => url.includes('format=jsonl'))).toBe(true)
      expect(new Set(hub.auth)).toEqual(new Set(['Bearer tok']))
    })

    it('joins a run that starts before midnight UTC in the day file and ends after it in the hub\'s journal', async () => {
      const dayFile = journalOf([{ kind: 'start', story: 'story:o/r#1', minutes: -30 }])
      const result = await report(['paths', '--archive', await archiveOf(life()), '--journal', dayFile], fakeHub([runLine('end', 'story:o/r#1', 30, 'live-end')]).deps)
      expect(result.journal).toMatchObject({ runs: 1, openRuns: 0, endsWithoutStart: 0 })
    })

    it('counts one end for a run the day file and the hub\'s journal both hold', async () => {
      const dayFile = journalOf([{ kind: 'start', story: 'story:o/r#1', minutes: 10 }, { kind: 'end', story: 'story:o/r#1', minutes: 50 }])
      const hub = fakeHub([runLine('start', 'story:o/r#1', 10, 'ev-0'), runLine('end', 'story:o/r#1', 50, 'ev-1')])
      const result = await report(['paths', '--archive', await archiveOf(life()), '--journal', dayFile], hub.deps)
      expect(result.journal).toMatchObject({ runs: 1, openRuns: 0, endsWithoutStart: 0 })
      expect(result.totals.threadHours).toBeCloseTo(40 / 60, 5)
    })

    it('says today\'s run events are not read when no hub is configured, and prints the rest', async () => {
      const result = await run(['paths', '--archive', await archiveOf(life()), '--journal', journalOf([{ kind: 'start', story: 'story:o/r#1', minutes: 10 }, { kind: 'end', story: 'story:o/r#1', minutes: 50 }])])
      expect(result.code).toBe(0)
      expect(result.out).toContain('Today\'s run events are not read: no hub is configured')
      expect(result.out).toContain('Thread hours and CI minutes per state')
    })

    it('says today\'s run events are not read when the hub is unreachable, exits 0 and still reports the day files', async () => {
      const dayFile = journalOf([{ kind: 'start', story: 'story:o/r#1', minutes: 10 }, { kind: 'end', story: 'story:o/r#1', minutes: 50 }])
      const down: MetricsDeps = { hub: { url: 'http://hub.test', token: 'tok' }, fetch: (async () => { throw new Error('connection refused') }) as typeof fetch }
      const result = await run(['paths', '--archive', await archiveOf(life()), '--journal', dayFile], down)
      expect(result.code).toBe(0)
      expect(result.out).toContain('Today\'s run events are not read: the hub at http://hub.test could not be read (connection refused)')
      expect(result.out).toContain('Thread hours and CI minutes per state')
      const json = await report(['paths', '--archive', await archiveOf(life()), '--journal', dayFile], fakeHub([], 401).deps)
      expect(json.live).toMatchObject({ events: 0, error: expect.stringContaining('401') })
      expect(json.journal).toMatchObject({ runs: 1 })
    })
  })

  it('reads <stateDir>/hub-journal from the config when --archive and --journal are both absent', async () => {
    const stateDir = tmpDir('metrics-paths-state-')
    const archive = createNodeRowLogArchive(join(stateDir, 'row-log-archive'), () => undefined)
    for (const entry of life()) await archive.append(entry)
    const journal = journalOf([{ kind: 'start', story: 'story:o/r#1', minutes: 0 }, { kind: 'end', story: 'story:o/r#1', minutes: 60 }])
    mkdirSync(join(stateDir, 'hub-journal'), { recursive: true })
    for (const name of readdirSync(journal)) writeFileSync(join(stateDir, 'hub-journal', name), readFileSync(join(journal, name)))
    const configPath = join(tmpDir('metrics-paths-config-'), 'config.json')
    writeFileSync(configPath, JSON.stringify(testConfig({ stateDir })))
    const result = await report(['paths', '--config', configPath])
    expect(result.journal).toMatchObject({ dir: join(stateDir, 'hub-journal'), runs: 1 })
    expect(result.totals.threadHours).toBe(1)
  })
})

describe('docketship metrics paths: archive location', () => {
  it('reads <stateDir>/row-log-archive from the config when --archive is absent', async () => {
    const stateDir = tmpDir('metrics-paths-state-')
    const archive = createNodeRowLogArchive(join(stateDir, 'row-log-archive'), () => undefined)
    for (const entry of walk('o/r#1', ['Ready', 'Answer'])) await archive.append(entry)
    const configPath = join(tmpDir('metrics-paths-config-'), 'config.json')
    writeFileSync(configPath, JSON.stringify(testConfig({ stateDir })))
    const result = await report(['paths', '--config', configPath])
    expect(result.archive).toBe(join(stateDir, 'row-log-archive'))
    expect(result.visits).toBe(2)
  })

  it('exits 1 naming --archive when there is no --archive and the config cannot be read', async () => {
    const result = await run(['paths', '--config', join(tmpDir('metrics-paths-config-'), 'missing.json')])
    expect(result.code).toBe(1)
    expect(result.err).toContain('--archive')
  })

  it('writes nothing to the archive directory', async () => {
    const dir = await archiveOf(walk('o/r#1', ['Ready', 'Answer']))
    const snapshotOf = () => readdirSync(dir).map((name) => [name, readFileSync(join(dir, name), 'utf8')])
    const before = snapshotOf()
    await run(['paths', '--archive', dir])
    await run(['paths', '--archive', dir, '--json'])
    expect(snapshotOf()).toEqual(before)
  })

  it('warns on stderr about an archive line it could not read and reports the rest', async () => {
    const dir = await archiveOf(walk('o/r#1', ['Ready', 'Answer']))
    const day = readdirSync(dir)[0] ?? ''
    writeFileSync(join(dir, day), `${readFileSync(join(dir, day), 'utf8')}{"at":"2026-11-18T00:`)
    const result = await run(['paths', '--archive', dir])
    expect(result.code).toBe(0)
    expect(result.err).toContain('1 line is not an archived entry')
    expect(result.out).toContain('Ready > Answer')
  })
})

describe('docketship metrics paths: arguments', () => {
  it.each([
    [['paths', '--since', 'last week']],
    [['paths', '--until', 'soon']],
    [['paths', '--repo', 'not-a-repo']],
    [['paths', '--kind', 'thread']],
    [['paths', '--top', '0']],
    [['paths', '--top', 'ten']],
    [['paths', '--bogus']],
    [['paths', 'extra']],
    [['audit']],
    [[]],
  ])('exits 2 and prints the usage line for %j', async (argv) => {
    const result = await run(argv)
    expect(result.code).toBe(2)
    expect(result.err).toContain('usage: docketship metrics paths')
    expect(result.out).toBe('')
  })

  it('is a hidden command named metrics in the CLI table', () => {
    const command = COMMANDS.find((candidate) => candidate.name === 'metrics')
    expect(command?.hidden).toBe(true)
    expect(command?.usage).toContain('metrics paths')
  })
})

describe('docketship metrics paths: from a real row log', () => {
  const rowOf = (input: { issue: IssueFacts; policy: RepoPolicy }, key: IssueFacts['key'], number: number): Row => {
    const issue: IssueFacts = { ...input.issue, key, number, url: `https://github.com/o/r/issues/${number}` }
    const sources: Sources = { github: { issues: [issue], prs: [], envs: [], problem: null }, t3: { threads: [], problem: null }, ledger: { launches: [], adopted: {}, snoozes: [], automation: [] }, policy: { repos: { 'o/r': input.policy } } }
    const row = deriveRows(sources, fixtureNow, createRowCache()).rows.find((candidate) => candidate.key === key)
    if (row === undefined) throw new Error(`no row derived for ${key}`)
    return row
  }

  it('reports the path, visits and loops of a story and of an epic that the log wrote to the archive, and the epic only under --kind epic', async () => {
    const dir = join(tmpDir('metrics-paths-e2e-'), 'row-log-archive')
    const clock = { t: T0 }
    const log = createRowLog(createMemoryStateStore(), () => new Date(clock.t).toISOString(), 'host-a', createNodeRowLogArchive(dir, () => undefined))
    // Each call derives both rows from facts in the state named, the way the hub derives them, and hands them to the log at the time named.
    const observe = (minutes: number, story: 'Ready' | 'Answer' | 'InReview' | 'ClosedDone', epic: 'Ready' | 'Answer' | 'ClosedDone'): void => {
      clock.t = T0 + minutes * MIN
      log.observeCore([rowOf(storyAt(story), 'story:o/r#5', 5), rowOf(epicAt(epic), 'epic:o/r#9', 9)])
    }
    observe(0, 'Ready', 'Ready')
    observe(30, 'Answer', 'Ready')
    observe(90, 'Ready', 'Answer')
    observe(120, 'InReview', 'Answer')
    observe(200, 'ClosedDone', 'ClosedDone')
    await log.flush()

    const stories = await report(['paths', '--archive', dir])
    expect(stories).toMatchObject({ kind: 'story', subjects: 1, visits: 5, sameState: 0, completed: 1, open: 0, unclassified: 0, kindFromStateNames: 0 })
    expect(stories.paths).toEqual([expect.objectContaining({ path: ['Ready', 'Answer', 'Ready', 'InReview', 'ClosedDone'], subjects: 1, completed: 1, medianMs: 200 * MIN, loops: 1 })])
    expect(Object.fromEntries(stories.states.map((s) => [s.state, s.visits]))).toEqual({ Ready: 2, Answer: 1, InReview: 1, ClosedDone: 1 })
    expect(stories.states.find((s) => s.state === 'Ready')).toMatchObject({ loops: 1, finished: 2, medianMs: 30 * MIN })
    expect(stories.states.find((s) => s.state === 'Answer')).toMatchObject({ loops: 0, finished: 1, medianMs: 60 * MIN })

    const epics = await report(['paths', '--archive', dir, '--kind', 'epic'])
    expect(epics).toMatchObject({ kind: 'epic', subjects: 1, visits: 3, completed: 1, unclassified: 0, kindFromStateNames: 0 })
    expect(epics.paths).toEqual([expect.objectContaining({ path: ['Ready', 'Answer', 'ClosedDone'], subjects: 1, completed: 1, medianMs: 200 * MIN, loops: 0 })])
  })

  // STL-6: the same story, with the hub's own writers behind every input: the row log (transitions and `recordCheck`) and its archive, and the story budget's run entries through the journal writers into a journal day file.
  it('reports thread hours and CI minutes per state from the real row log, archive and journal day files', async () => {
    const root = tmpDir('metrics-paths-e2e-')
    const archiveDir = join(root, 'row-log-archive')
    const journalDir = join(root, 'hub-journal')
    const clock = { t: T0 }
    const at = (minutes: number): string => new Date(T0 + minutes * MIN).toISOString()
    const log = createRowLog(createMemoryStateStore(), () => new Date(clock.t).toISOString(), 'host-a', createNodeRowLogArchive(archiveDir, () => undefined))
    const observe = (minutes: number, story: 'Ready' | 'Answer' | 'InReview' | 'ClosedDone'): void => {
      clock.t = T0 + minutes * MIN
      log.observeCore([rowOf(storyAt(story), 'story:o/r#5', 5)])
    }
    observe(0, 'Ready')
    observe(30, 'Answer')
    observe(90, 'Ready')
    observe(120, 'InReview')
    observe(200, 'ClosedDone')
    // Three checks of PR 40, which closes story 5 when the first two complete (the hub knows it then) and nothing when the third does. The hub's check entry carries these fields.
    const check = (name: string, completedMin: number, durationMin: number, closes: string[]): void =>
      log.recordCheck('pr:o/r#40', { name, startedAt: at(completedMin - durationMin), completedAt: at(completedMin), conclusion: 'success', durationMs: durationMin * MIN, deliveryId: `delivery-${name}`, closes }, at(completedMin))
    check('lint', 20, 4, ['o/r#5'])
    check('build', 140, 6, ['o/r#5'])
    check('e2e', 125, 3, [])
    await log.flush()

    // The story budget writes its run entries and the journal writers turn each into a journal event, as in the hub. Two runs end; a third is still going.
    const journal = createJournal({ store: createMemoryStateStore(), files: createNodeJournalFiles(journalDir), now: () => new Date(clock.t), newId: (() => { let n = 0; return () => `ev-${++n}` })() })
    const writers = createJournalWriters({ journal, now: () => new Date(clock.t), warn: () => undefined, subjectOf: () => undefined, inputsOf: async () => ({}) })
    const budget = createStoryBudget({ store: createMemoryStateStore(), now: () => new Date(clock.t), park: async () => undefined, holder: 'hub', warn: () => undefined, onEntry: writers.budget })
    const running = (ordinal: number, sinceMin: number) => [{ threadId: 'thread-5', ordinal, since: at(sinceMin) }]
    const move2 = async (minutes: number, runs: Array<{ threadId: string; ordinal: number; since: string }>): Promise<void> => {
      clock.t = T0 + minutes * MIN
      await budget.recordRuns('story:o/r#5', runs)
    }
    await move2(10, running(1, 10))
    await move2(50, [])
    await move2(100, running(2, 100))
    await move2(160, [])
    await move2(170, running(3, 170))
    await journal.archiveDay('2026-11-18')

    const result = await report(['paths', '--archive', archiveDir, '--journal', journalDir])
    // Ready 0-30 and 90-120, Answer 30-90, InReview 120-200, ClosedDone from 200. Run 1 (10-50) is 20 minutes in Ready and 20 in Answer; run 2 (100-160) is 20 in Ready and 40 in InReview; run 3 is open.
    const hours = Object.fromEntries(result.states.map((s) => [s.state, s.threadHours]))
    expect(hours.Ready).toBeCloseTo(40 / 60, 9)
    expect(hours.Answer).toBeCloseTo(20 / 60, 9)
    expect(hours.InReview).toBeCloseTo(40 / 60, 9)
    expect(hours.ClosedDone).toBe(0)
    expect(result.totals.threadHours).toBeCloseTo(100 / 60, 9)
    expect(result.journal).toEqual({ dir: journalDir, runs: 2, openRuns: 1, endsWithoutStart: 0 })
    // Check 'lint' completes at minute 20 (Ready), 'build' at 140 (InReview); 'e2e' names no story.
    const minutes = Object.fromEntries(result.states.map((s) => [s.state, s.ciMinutes]))
    expect(minutes).toEqual({ Ready: 4, Answer: 0, InReview: 6, ClosedDone: 0 })
    expect(result.totals.ciMinutes).toBe(10)
    expect(result.unattributed).toMatchObject({ ciMinutes: 3, checks: 1 })
    expect(result.ci).toEqual({ checks: 3, duplicates: 0, skipped: 0 })
    expect(result.paths).toEqual([expect.objectContaining({ path: ['Ready', 'Answer', 'Ready', 'InReview', 'ClosedDone'], completed: 1, meanCiMinutes: 10 })])
    expect(result.paths[0]?.meanThreadHours).toBeCloseTo(100 / 60, 9)
  })
})
