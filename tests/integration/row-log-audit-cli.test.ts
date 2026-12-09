// #1334: `docketship row-log audit` reads the row log read-only and reports the patterns that broke the state machine before. #2132: the log is in the state store; with none configured, in `state.db` beside the picker.db that `--db` names.
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_BUDGETS } from '../../src/core/model.js'
import { rowLogMain } from '../../src/cli/commands/row-log-audit-cli.js'
import { ROW_LOG_SUBJECT_SET } from '../../packages/hub/src/rows/shared-row-log.js'
import { createMemoryStateStore } from '../../src/state/memory-state-store.js'
import { createSqliteStateStore } from '../../src/state/sqlite-state-store.js'
import type { StateStore } from '../../src/state/state-store.js'
import { tmpDir } from '../helpers/tmp.js'

interface Seed {
  subject: string
  at: string
  kind: 'transition' | 'attempt'
  layer: 'core' | 'action' | 'automation'
  entry: Record<string, unknown>
}

/** Writes the seeds the way the bridge does: one stream per subject and layer, and the subject index. */
async function seedStore(store: StateStore, seeds: Seed[]): Promise<void> {
  for (const seed of seeds) await store.append(`rowlog:${seed.layer}:${seed.subject}`, { at: seed.at, kind: seed.kind, layer: seed.layer, entry: seed.entry })
  await store.putRecords(ROW_LOG_SUBJECT_SET, Object.fromEntries(seeds.map((seed) => [seed.subject, seed.at])))
}

/** A temp directory with a `state.db` holding the seeds; returns the path of the picker.db that would sit beside it. */
async function fixtureDb(seeds: Seed[]): Promise<string> {
  const dir = tmpDir('row-log-audit-')
  const state = createSqliteStateStore({ path: join(dir, 'state.db') })
  await seedStore(state, seeds)
  await state.close()
  return join(dir, 'picker.db')
}

const row = (section: string, label: string) => ({ section, need: 'none', label, actions: [], facts: {}, work: null })
const move = (subject: string, at: string, from: [string, string] | null, to: [string, string]): Seed => ({
  subject,
  at,
  kind: 'transition',
  layer: 'core',
  entry: { before: from ? row(from[0], from[1]) : null, after: row(to[0], to[1]) },
})
const attempt = (subject: string, at: string, layer: 'action' | 'automation', entry: Record<string, unknown>): Seed => ({ subject, at, kind: 'attempt', layer, entry })

async function run(argv: string[], rowLogStore?: () => StateStore) {
  const out: string[] = []
  const err: string[] = []
  const code = await rowLogMain(argv, { out: (t) => out.push(t), err: (t) => err.push(t), env: {}, configPath: '/nonexistent/config.json', ...(rowLogStore === undefined ? {} : { rowLogStore }) })
  return { code, out: out.join('\n'), err: err.join('\n') }
}

const failed = (n: number, base: string, text: string, key: 'error' | 'detail', id: 'op' | 'rule', name: string, layer: 'action' | 'automation', subject: string): Seed[] =>
  Array.from({ length: n }, (_, i) => attempt(subject, `${base}${i}:00.000Z`, layer, { [id]: name, outcome: 'failed', [key]: text }))

describe('row-log audit', () => {
  const seeds: Seed[] = [
    // Round trip: Working -> Waiting -> Working in 10 minutes.
    move('o/r#1', '2026-10-29T10:00:00.000Z', null, ['active', 'Working']),
    move('o/r#1', '2026-10-29T10:05:00.000Z', ['active', 'Working'], ['active', 'Waiting']),
    move('o/r#1', '2026-10-29T10:15:00.000Z', ['active', 'Waiting'], ['active', 'Working']),
    // Suffix-only flips: not a round trip.
    move('o/r#2', '2026-10-29T10:00:00.000Z', ['active', 'Working'], ['active', 'Working (T3 unreadable)']),
    move('o/r#2', '2026-10-29T10:05:00.000Z', ['active', 'Working (T3 unreadable)'], ['active', 'Working']),
    // Slow flip: A -> B -> A after two hours.
    move('o/r#3', '2026-10-29T10:00:00.000Z', ['active', 'Working'], ['active', 'Waiting']),
    move('o/r#3', '2026-10-29T12:30:00.000Z', ['active', 'Waiting'], ['active', 'Working']),
    // Done exit.
    move('o/r#4', '2026-10-29T11:00:00.000Z', ['done', 'Done'], ['active', 'Working']),
    // Repeated failures: action op x3 and automation rule x3 (+ one different text, below 3).
    ...failed(3, '2026-10-29T13:0', 'T3 down', 'error', 'op', 'start', 'action', 'o/r#5'),
    ...failed(3, '2026-10-29T14:0', 'rate limited', 'detail', 'rule', 'wake', 'automation', 'o/r#5'),
    ...failed(2, '2026-10-29T15:0', 'boom', 'detail', 'rule', 'wake', 'automation', 'o/r#5'),
    // Cap overrun: nudge sent cap+1 times.
    ...Array.from({ length: DEFAULT_BUDGETS.nudgeCap + 1 }, (_, i) => attempt('o/r#6', `2026-10-29T16:0${i}:00.000Z`, 'automation', { rule: 'nudge', outcome: 'sent', detail: 'nudged' })),
    // Before --since.
    move('o/r#7', '2026-10-01T11:00:00.000Z', ['done', 'Done'], ['active', 'Working']),
  ]

  it('reports each of the four finding kinds and ignores a suffix-only flip', async () => {
    const db = await fixtureDb(seeds)
    const { code, out } = await run(['audit', '--db', db, '--since', '2026-10-28'])
    expect(code).toBe(0)
    expect(out).toMatch(/round-trip \(1\)/)
    expect(out).toMatch(/done-exit \(1\)/)
    expect(out).toMatch(/repeated-failure \(2\)/)
    expect(out).toMatch(/cap-overrun \(1\)/)
    expect(out).toContain('o/r#1')
    expect(out).toContain('Working -> Waiting -> Working')
    expect(out).not.toContain('o/r#2')
    expect(out).not.toContain('o/r#3')
    expect(out).not.toContain('o/r#7')
    expect(out).toContain('o/r#4')
    expect(out).toContain('T3 down')
    expect(out).toContain('rate limited')
    expect(out).not.toContain('boom')
    expect(out).toContain('o/r#6')
    expect(out).toContain('first 2026-10-29T10:00:00.000Z')
  })

  it('--json prints the findings as JSON', async () => {
    const db = await fixtureDb(seeds)
    const { code, out } = await run(['audit', '--db', db, '--since', '2026-10-28', '--json'])
    expect(code).toBe(0)
    const parsed = JSON.parse(out) as { findings: Array<{ kind: string; subject: string; count: number; first: string; last: string }> }
    expect(parsed.findings.map((f) => f.kind).sort()).toEqual(['cap-overrun', 'done-exit', 'repeated-failure', 'repeated-failure', 'round-trip'])
    const cap = parsed.findings.find((f) => f.kind === 'cap-overrun')
    expect(cap).toMatchObject({ subject: 'o/r#6', count: DEFAULT_BUDGETS.nudgeCap + 1 })
  })

  it('reads the shared store when the caller has one, and --since drops older entries', async () => {
    const shared = createMemoryStateStore()
    await seedStore(shared, seeds)
    const { code, out } = await run(['audit', '--db', '/nonexistent/picker.db', '--since', '2026-10-28'], () => shared)
    expect(code).toBe(0)
    expect(out).toMatch(/round-trip \(1\)/)
    expect(out).not.toContain('o/r#7')
  })

  it('exits 0 with no findings and nonzero on an unreadable DB', async () => {
    const empty = await fixtureDb([])
    expect((await run(['audit', '--db', empty])).code).toBe(0)
    const missing = await run(['audit', '--db', join(tmpdir(), 'row-log-audit-does-not-exist', 'picker.db')])
    expect(missing.code).toBe(1)
    expect(missing.err).toContain('state.db')
    expect((await run(['bogus'])).code).toBe(2)
  })
})
