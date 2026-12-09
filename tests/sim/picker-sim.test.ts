// reqts/picker-sim.md: the story lifecycle run forward over the real derive, decision and launch rules. A known gap is an `it.fails` naming its cause; an unlisted violation fails the run.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { checkTick, duplicateGroups, newInvariantState, pickProblems, type InvariantCode, type Violation } from './invariants.js'
import { firstViolations, reportText, type RunResult } from './report.js'
import { createWorld, type Card, type World } from './world.js'
import type { Decision } from '../../src/core/model.js'

const SEEDS = [1, 2, 3, 4, 5, 6]
const TICKS = 60

async function run(seed: number): Promise<{ result: RunResult; world: World }> {
  const world = createWorld({ seed })
  const state = newInvariantState()
  const violations: Violation[] = []
  let final = await world.tick()
  violations.push(...checkTick(final, world, state))
  for (let i = 1; i < TICKS; i++) {
    final = await world.tick()
    violations.push(...checkTick(final, world, state))
  }
  return { result: { seed, ticks: TICKS, final, violations }, world }
}

/** A known gap: the violations it covers and why they happen on develop. */
interface Gap {
  id: string
  code: InvariantCode
  covers: (v: Violation) => boolean
  cause: string
}

const GAPS: Gap[] = [
  {
    id: 'live-ask-engineering',
    code: 'owner-only-live',
    covers: () => true,
    cause: 'a live AskUserQuestion about an engineering choice stays on the owner\'s card: only the hub answer pass (packages/hub/src/answer-pass.ts) covers a live ask, it needs a model command, and the sim does not wire it',
  },
  {
    id: 'quota-ghost-hides-question',
    code: 'stuck',
    covers: (v) => v.detail.startsWith('section waiting'),
    cause: 'a story relaunched after a quota failure shows its older errored thread as "Waiting on quota" (no reset time) once the newer thread settles, which hides the newer thread\'s parked owner question behind no card; the sim never settles the failed thread, so production may differ',
  },
  {
    id: 'pr-and-story-both-ask',
    code: 'duplicate-question',
    covers: () => true,
    cause: 'a finished thread puts two cards on the needs-you list with the same question: the story row and the row of the PR that closes it each ask "The thread says the work is done. Accept it?"',
  },
]

const results = new Map<number, RunResult>()
const worlds = new Map<number, World>()
beforeAll(async () => {
  for (const seed of SEEDS) {
    const { result, world } = await run(seed)
    results.set(seed, result)
    worlds.set(seed, world)
  }
}, 120_000)

afterAll(() => {
  process.stdout.write(`\n${reportText([...results.values()])}\n`)
})

const all = (): Violation[] => [...results.values()].flatMap((r) => firstViolations(r.violations))

describe('picker simulator, seeds 1 to 6', () => {
  it('reports no invariant violation outside the known gaps', () => {
    const unknown = all().filter((v) => !GAPS.some((g) => g.code === v.code && g.covers(v)))
    expect(unknown.map((v) => `${v.code} ${v.key} tick ${v.tick}: ${v.detail} [${v.trace}]`)).toEqual([])
  })

  it('runs the same seed to the same violations', async () => {
    const again = await run(SEEDS[0]!)
    expect(again.result.violations).toEqual(results.get(SEEDS[0]!)!.violations)
  })

  it('moves every story: each seed closes at least half of its stories', () => {
    for (const r of results.values()) {
      const closed = r.final.rows.filter((row) => row.kind === 'story' && row.presentation.section === 'done').length
      expect(closed, `seed ${r.seed}`).toBeGreaterThanOrEqual(Math.ceil(world(r.seed).stories.length / 2))
    }
  })

  // Fixed gaps. Each test asserts the repair ran in this seed set (the history holds the behaviors in order) and no violation of its kind is left.
  const histories = (): Array<readonly string[]> => [...worlds.values()].flatMap((w) => [...w.history.values()])
  const hasSequence = (h: readonly string[], seq: readonly string[]): boolean => h.some((_, at) => seq.every((b, i) => h[at + i] === b))

  it('a question the Answer launch parked again reaches the owner once, with a recommendation and a "parked this question twice" why line', () => {
    expect(histories().some((h) => hasSequence(h, ['answer-park-again', 'recommend']))).toBe(true)
    expect(all().filter((v) => v.code === 'owner-only')).toEqual([])
  })

  it('a thread that stopped silently is nudged twice, then retried, and its story moves again', () => {
    expect(histories().some((h) => hasSequence(h, ['silent']) && h.length > h.indexOf('silent') + 1)).toBe(true)
    expect(all().filter((v) => v.code === 'stuck' && v.trace.endsWith('silent'))).toEqual([])
  })

  describe('known gaps (each fails today; when one is fixed its it.fails turns red and the entry goes)', () => {
    for (const gap of GAPS) {
      it.fails(`${gap.id}: ${gap.cause}`, () => {
        const hit = all().filter((v) => v.code === gap.code && gap.covers(v))
        expect(hit.map((v) => `${v.key} tick ${v.tick} [${v.trace}]`)).toEqual([])
      })
    }
  })
})

const world = (seed: number): World => worlds.get(seed)!

// The invariants themselves: a synthetic card that breaks each rule must be reported, so a quiet run means the world is clean and not that the check is blind.
describe('invariant checks fire on a card that breaks them', () => {
  const decision = (over: Partial<Decision>): Decision => ({ question: 'q', why: 'w', options: [{ op: 'reply', label: 'Reply', outcome: 'o' }, { op: 'settle', label: 'Settle', outcome: 'o' }], ...over })
  const card = (key: string, d: Decision): Card => ({ key, repo: 'acme/widgets', story: 1, since: 0, decision: d, row: undefined as never, question: d.question })

  it('names a pick that is not an option, and a recommendation that leads with another option', () => {
    expect(pickProblems(decision({ pick: 'merge' }))).toHaveLength(1)
    expect(pickProblems(decision({ pick: 'reply', recommendation: 'Settle. It is done.' }))).toHaveLength(1)
    expect(pickProblems(decision({ pick: 'reply', recommendation: 'Reply. It asked.' }))).toEqual([])
  })

  it('names a question with two recommended choices', () => {
    const q = { question: 'Which?', header: 'h', multiSelect: false, options: [{ label: 'A (Recommended)', description: '' }, { label: 'B (Recommended)', description: '' }] }
    expect(pickProblems(decision({ questions: [q] }))).toHaveLength(1)
  })

  it('groups two cards that name the same issue in the same question', () => {
    const d = decision({ question: 'Should #12 cache the lookup?' })
    const cards = [card('story:acme/widgets#12', d), card('story:acme/widgets#13', d)]
    expect(duplicateGroups(cards, (k) => Number(k.slice(k.lastIndexOf('#') + 1)))).toHaveLength(1)
    expect(duplicateGroups([card('story:acme/widgets#12', decision({ question: 'Retry?' })), card('story:acme/widgets#13', decision({ question: 'Retry?' }))], (k) => Number(k.slice(k.lastIndexOf('#') + 1)))).toEqual([])
  })
})
