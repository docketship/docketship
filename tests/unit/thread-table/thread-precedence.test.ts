// docketship#2053: row order is pinned. For each pair of rows, the two rows' minimal inputs are merged into one input; where both predicates match it,
// the earlier row (or one earlier still) must win. merge() cannot combine two different runs, messages or texts, so every pair it cannot build is one of two kinds:
// a pair some hand-built input matches (HAND_BUILT, asserted the same way), or a pair that is exclusive by a stated mechanism (EXCLUSIVE, asserted never to co-match across the sweep).
// A pair skipped only because merge() conflicts is not allowed: the lists must account for every one.
import { describe, expect, it } from 'vitest'
import { THREAD_ROWS, evaluateThread, type ThreadFactsInput } from '../../../packages/core/src/index.ts'
import type { LaunchRecord, ThreadFacts } from '../../../src/core/model.js'
import { ago, facts, finishedWith, launch, MIN, now, ROW_INPUT, run, thread, msg, sweepInputs } from './helpers.ts'

const key = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (x instanceof Map ? ['Map', [...x]] : x instanceof Set ? ['Set', [...x]] : x))
const same = (a: unknown, b: unknown): boolean => key(a) === key(b)
const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Map) && !(v instanceof Set)

/** A field one side leaves at its default takes the other side's value; two plain objects merge field by field; two different scalars, arrays, maps or sets conflict. */
function mergeValue(dflt: unknown, a: unknown, b: unknown): { v: unknown } | null {
  if (same(a, dflt)) return { v: b }
  if (same(b, dflt) || same(a, b)) return { v: a }
  if (isPlain(a) && isPlain(b)) {
    const base = isPlain(dflt) ? dflt : {}
    const out: Record<string, unknown> = {}
    for (const k of Object.keys({ ...base, ...a, ...b })) {
      const m = mergeValue(base[k], a[k], b[k])
      if (m === null) return null
      if (m.v !== undefined) out[k] = m.v
    }
    return { v: out }
  }
  return null
}

const BASE_THREAD = thread({ threadId: 'base' })

/** Two inputs with one bound thread each merge those threads (ids aside); the merged input lists the merged thread. */
function merge(a: ThreadFactsInput, b: ThreadFactsInput): ThreadFactsInput | null {
  const { bound: boundA, allThreads: allA, ...restA } = a
  const { bound: boundB, allThreads: allB, ...restB } = b
  const dflt = facts()
  const { bound: _db, allThreads: _da, ...restDefault } = dflt
  const rest = mergeValue(restDefault, restA, restB)
  if (rest === null || !isPlain(rest.v)) return null
  let bound: ThreadFacts[]
  const ta = boundA[0]
  const tb = boundB[0]
  if (ta !== undefined && tb !== undefined) {
    const m = mergeValue({ ...BASE_THREAD, threadId: 'x' }, { ...ta, threadId: 'x' }, { ...tb, threadId: 'x' })
    if (m === null || !isPlain(m.v)) return null
    bound = [{ ...BASE_THREAD, ...m.v, threadId: ta.threadId }]
  } else bound = [...boundA, ...boundB]
  const allThreads = new Map([...allA, ...allB, ...bound.map((t): [string, ThreadFacts] => [t.threadId, t])].filter(([id]) => bound.some((t) => t.threadId === id) || false))
  return { ...facts(bound, { allThreads }), ...rest.v }
}

const pairs = THREAD_ROWS.flatMap((early, i) => THREAD_ROWS.slice(i + 1).map((late) => ({ early, late, i })))
const ids = THREAD_ROWS.map((r) => r.id)
const pairKey = (a: string, b: string): string => (ids.indexOf(a) < ids.indexOf(b) ? `${a}/${b}` : `${b}/${a}`)

// --- hand-built inputs for the pairs merge() cannot build but one input can match ---

type Issue = NonNullable<ThreadFactsInput['issue']>
interface Ingredient { text?: string; gone?: true; fail?: string; cancelled?: true; issue?: Issue; capZero?: true }

const WAIT = 'WAITING ON JAMES: the choice'
const CHILD = 'WAITING ON #children'
const SETTLE = 'YOU CAN SETTLE THIS ISSUE NOW'
const ASK = 'Shall it go on?'
const PARKED: Issue = { parked: ['which way?'], labels: ['needs-decision'] }
const REPORT_DONE: Issue = { parked: [], labels: [], report: { state: 'settled' } }
const REPORT_WAIT: Issue = { parked: [], labels: [], report: { state: 'waiting', waitsOn: 'alice' } }
const QUOTA = 'You hit your weekly limit'

/** One thread with every ingredient: the message lines in order (the newest message holds them all), a missing worktree, a failed run, a cancelled question, a typed report, a zero nudge cap. */
function hand(...parts: Ingredient[]): ThreadFactsInput {
  const lines = parts.flatMap((p) => (p.text === undefined ? [] : [p.text]))
  const failed = parts.find((p) => p.fail !== undefined)?.fail
  const cancelled = parts.some((p) => p.cancelled)
  const over: Partial<ThreadFacts> = {
    ...(parts.some((p) => p.gone) ? { missingWorktree: { path: '/gone', checkedOutAt: null } } : {}),
    ...(cancelled ? { cancelledUserInput: { text: 'which way?', askedAt: ago(20 * MIN), cancelledAt: ago(19 * MIN) } } : {}),
  }
  const requestedAt = cancelled ? ago(40 * MIN) : ago(5 * MIN)
  const t = failed !== undefined
    ? thread({ ...over, runs: [run('failed', { requestedAt, ...(failed === '' ? {} : { error: failed }) })], messages: lines.length === 0 ? [] : [msg({ text: lines.join('\n'), createdAt: ago(30 * MIN) })] })
    : lines.length === 0 && !cancelled
      ? finishedWith('ok', over)
      : thread({ ...over, runs: [run('completed', { requestedAt })], messages: [msg({ text: lines.length === 0 ? 'ok' : lines.join('\n'), createdAt: cancelled ? ago(30 * MIN) : ago(MIN) })] })
  const issue = parts.find((p) => p.issue !== undefined)?.issue
  return facts([t], { ...(issue === undefined ? {} : { issue }), ...(parts.some((p) => p.capZero) ? { budgets: { ...facts().budgets, nudgeCap: 0 } } : {}) })
}

const CANCELLED: Ingredient = { cancelled: true }
const GONE: Ingredient = { gone: true }
const CAP: Ingredient = { capZero: true }

/** A thread that failed a launch newer than itself, the launch's own thread listed (so a newer failure does not replace the ending). */
function withFailedLaunch(code: LaunchRecord['errorCode'], t: ThreadFacts, ...rest: Partial<LaunchRecord>[]): ThreadFactsInput {
  const l = launch({ errorCode: code, errorText: code === 'internal' ? 'step worktree: Error: x' : null, ...Object.assign({}, ...rest) })
  return facts([t], { launches: [l], allThreads: new Map([[t.threadId, t], [l.threadId, thread({ threadId: l.threadId })]]) })
}

const OLD_LAUNCH = { attemptedAt: ago(10 * MIN) }
const failedRunThread = (): ThreadFacts => thread({ runs: [run('failed', { error: 'boom' })], messages: [] })

const HAND_BUILT: Record<string, ThreadFactsInput> = {
  // launch rows: an unlisted launch past its deadline on a down environment matches all three launch rows; each failure code matches its own row and the general one.
  'launch-env-unreachable/launch-not-listed': facts([], { launches: [launch({ ...OLD_LAUNCH, environmentId: 'env1' })], unreachableEnvironments: new Map([['env1', { kind: 'network' }]]) }),
  'launch-env-unreachable/launch-unlisted': facts([], { launches: [launch({ ...OLD_LAUNCH, environmentId: 'env1' })], unreachableEnvironments: new Map([['env1', { kind: 'auth' }]]) }),
  'launch-not-listed/launch-unlisted': facts([], { launches: [launch(OLD_LAUNCH)] }),
  'launch-failed-config-blocked/launch-failed': facts([], { launches: [launch({ errorCode: 'config-blocked', errorText: 'Provider instance "x" is disabled for project p' })] }),
  'launch-failed-internal/launch-failed': facts([], { launches: [launch({ errorCode: 'internal', errorText: 'step worktree: Error: x' })] }),
  // a thread before its first reply and a newer failed launch
  'starting/launch-failed': withFailedLaunch('t3-rejected', thread({ createdAt: ago(5 * MIN) })),
  'starting/launch-failed-config-blocked': withFailedLaunch('config-blocked', thread({ createdAt: ago(5 * MIN) })),
  'starting/launch-failed-internal': withFailedLaunch('internal', thread({ createdAt: ago(5 * MIN) })),
  // a stuck ending is replaced only when the failed launch's own thread is unlisted; with it listed, the ending stands and the failed-launch row matches too
  'ended-errored/launch-failed-internal': withFailedLaunch('internal', failedRunThread()),
  'ended-missing/launch-failed-internal': { ...withFailedLaunch('internal', finishedWith('ok')), budgets: { ...facts().budgets, nudgeCap: 0 } },
  // the quiet row and the plain row of one phase: the plain row matches whatever the clock says
  'stalled-first-reply/starting': facts([thread({ createdAt: ago(20 * MIN) })]),
  'stalled-quiet-running/working': ROW_INPUT['stalled-quiet-running'] ?? facts(),
  'stalled-quiet-delegating/delegating': ROW_INPUT['stalled-quiet-delegating'] ?? facts(),
  // ending rows on one finished thread: the message text carries a children wait, a WAITING ON line, the settle banner and a trailing question together
  'ended-children-wait-problem/ended-waiting': hand({ text: CHILD }),
  'ended-children-wait-problem/ended-claims-done': hand({ text: CHILD }, { text: SETTLE }),
  'ended-children-wait-problem/ended-question': hand({ text: CHILD }, { text: ASK }),
  'ended-children-wait-problem/ended-parked': hand({ text: CHILD }, { issue: PARKED }),
  'ended-children-wait-problem/ended-worktree-missing-idle': hand({ text: CHILD }, GONE),
  'ended-children-wait-problem/ended-missing': hand({ text: CHILD }, CAP),
  'ended-children-wait-problem/ended-silent': hand({ text: CHILD }),
  'ended-waiting/ended-claims-done': hand({ text: WAIT }, { text: SETTLE }),
  'ended-waiting/ended-question': hand({ text: SETTLE }, { text: WAIT }, { text: ASK }),
  'ended-waiting/ended-parked': hand({ text: WAIT }, { issue: PARKED }),
  'ended-waiting/ended-worktree-missing-idle': hand({ text: WAIT }, GONE),
  'ended-waiting/ended-missing': hand({ text: WAIT }, CAP),
  'ended-waiting/ended-silent': hand({ text: WAIT }),
  'ended-claims-done/ended-question': hand({ text: SETTLE }, { text: ASK }),
  'ended-claims-done/ended-parked': hand({ text: SETTLE }, { issue: PARKED }),
  'ended-claims-done/ended-worktree-missing-idle': hand({ text: SETTLE }, GONE),
  'ended-claims-done/ended-missing': hand({ text: SETTLE }, CAP),
  'ended-claims-done/ended-silent': hand({ text: SETTLE }),
  'ended-question/ended-parked': hand({ text: ASK }, { issue: PARKED }),
  'ended-question/ended-worktree-missing-idle': hand({ text: ASK }, GONE),
  'ended-question/ended-missing': hand({ text: ASK }, CAP),
  'ended-question/ended-silent': hand({ text: ASK }),
  'ended-parked/ended-worktree-missing-idle': hand({ issue: PARKED }, GONE),
  'ended-parked/ended-missing': hand({ issue: PARKED }, CAP),
  'ended-parked/ended-silent': hand({ issue: PARKED }),
  'ended-worktree-missing-idle/ended-missing': hand(GONE, CAP),
  'ended-worktree-missing-idle/ended-silent': hand(GONE),
  'ended-report-done/ended-report-waiting': hand({ issue: REPORT_DONE }),
  'ended-report-done/ended-worktree-missing-idle': hand({ issue: REPORT_DONE }, GONE),
  'ended-report-done/ended-missing': hand({ issue: REPORT_DONE }, CAP),
  'ended-report-done/ended-silent': hand({ issue: REPORT_DONE }),
  'ended-report-waiting/ended-worktree-missing-idle': hand({ issue: REPORT_WAIT }, GONE),
  'ended-report-waiting/ended-missing': hand({ issue: REPORT_WAIT }, CAP),
  'ended-report-waiting/ended-silent': hand({ issue: REPORT_WAIT }),
  // failed-run rows: a failed run with a missing worktree and a quota error matches all three; the cancelled-question row ignores the run
  'ended-worktree-missing-failed/ended-errored-quota': hand(GONE, { fail: QUOTA }),
  'ended-worktree-missing-failed/ended-errored': hand(GONE, { fail: 'boom' }),
  'ended-errored-quota/ended-errored': hand({ fail: QUOTA }),
  'ended-question-cancelled/ended-worktree-missing-failed': hand(CANCELLED, GONE, { fail: '' }),
  'ended-question-cancelled/ended-errored-quota': hand(CANCELLED, { fail: QUOTA }),
  'ended-question-cancelled/ended-errored': hand(CANCELLED, { fail: 'boom' }),
  'ended-question-cancelled/ended-report-done': hand(CANCELLED, { issue: REPORT_DONE }),
  'ended-question-cancelled/ended-report-waiting': hand(CANCELLED, { issue: REPORT_WAIT }),
  'ended-question-cancelled/ended-children-wait-problem': hand(CANCELLED, { text: CHILD }),
  'ended-question-cancelled/ended-waiting': hand(CANCELLED, { text: WAIT }),
  'ended-question-cancelled/ended-claims-done': hand(CANCELLED, { text: SETTLE }),
  'ended-question-cancelled/ended-question': hand(CANCELLED, { text: ASK }),
  'ended-question-cancelled/ended-parked': hand(CANCELLED, { issue: PARKED }),
  'ended-question-cancelled/ended-worktree-missing-idle': hand(CANCELLED, GONE),
  'ended-question-cancelled/ended-missing': hand(CANCELLED, CAP),
  'ended-question-cancelled/ended-silent': hand(CANCELLED),
}

// --- pairs that no input can match, each with the mechanism that excludes it ---

const NON_ENDED_PHASES: string[][] = [['asking'], ['stalled-first-reply', 'starting'], ['stalled-quiet-running', 'working'], ['stalled-quiet-delegating', 'delegating']]
const ENDED = [
  'ended-question-cancelled', 'ended-worktree-missing-failed', 'ended-errored-quota', 'ended-errored', 'ended-report-done', 'ended-report-waiting', 'ended-children-wait-problem', 'ended-waiting',
  'ended-claims-done', 'ended-question', 'ended-parked', 'ended-worktree-missing-idle', 'ended-missing', 'ended-silent',
]

/** Rows on different sides of a group never match one input; `sides` lists the rows of each side. */
const EXCLUSIVE: Array<{ reason: string; sides: string[][] }> = [
  { reason: 'the current thread is in one phase: an open user input, before its first reply, running, finished with an open subagent, or past all of those', sides: [...NON_ENDED_PHASES, ['environment-unread', ...ENDED]] },
  { reason: 'a thread read from a failed environment (lastGoodAt set) never reaches an ended row, and an ended row needs lastGoodAt unset', sides: [['environment-unread'], ENDED] },
  { reason: 'a failed run decides its own ending before any text is read, and the prose, report, parked, worktree-idle, missing and silent rows need a run that did not fail', sides: [['ended-worktree-missing-failed', 'ended-errored-quota', 'ended-errored'], ENDED.filter((r) => !['ended-question-cancelled', 'ended-worktree-missing-failed', 'ended-errored-quota', 'ended-errored'].includes(r))] },
  { reason: 'a typed report replaces the prose parsers, and every prose row and the parked row need no report', sides: [['ended-report-done', 'ended-report-waiting'], ['ended-children-wait-problem', 'ended-waiting', 'ended-claims-done', 'ended-question', 'ended-parked']] },
  { reason: 'the nudge cap is either reached or not', sides: [['ended-missing'], ['ended-silent']] },
  { reason: 'the newest launch record is one record: unlisted with no error code, or failed with one', sides: [['launch-env-unreachable', 'launch-not-listed', 'launch-unlisted'], ['launch-failed-config-blocked', 'launch-failed-internal', 'launch-failed']] },
  { reason: 'a launch record holds one error code', sides: [['launch-failed-config-blocked'], ['launch-failed-internal']] },
]

const exclusivePairs = new Map<string, string>()
for (const g of EXCLUSIVE) {
  g.sides.forEach((side, i) => g.sides.slice(i + 1).forEach((other) => side.forEach((a) => other.forEach((b) => exclusivePairs.set(pairKey(a, b), g.reason)))))
}

const built: string[] = []
const unbuildable: string[] = []

describe('thread row precedence', () => {
  for (const { early, late, i } of pairs) {
    it(`${early.id} before ${late.id}`, () => {
      const a = ROW_INPUT[early.id]
      const b = ROW_INPUT[late.id]
      if (a === undefined || b === undefined) throw new Error('missing row input')
      const key = `${early.id}/${late.id}`
      const merged = merge(a, b)
      const hand_ = HAND_BUILT[key]
      const input = merged !== null && early.when(merged, now) !== null && late.when(merged, now) !== null ? merged : null
      if (input === null) unbuildable.push(key)
      else built.push(key)
      // A pair merge() builds is never also listed by hand or as exclusive; every other pair has a hand-built input or an exclusivity reason.
      if (input !== null) {
        expect(hand_, `${key} is built by merge(); drop it from HAND_BUILT`).toBeUndefined()
        expect(exclusivePairs.has(key), `${key} is built by merge(); it is not exclusive`).toBe(false)
      } else if (hand_ === undefined) {
        expect(exclusivePairs.has(key), `${key}: no hand-built input and no exclusivity reason`).toBe(true)
      }
      for (const candidate of [input, hand_]) {
        if (candidate === null || candidate === undefined) continue
        expect(early.when(candidate, now), `${early.id} must match`).not.toBeNull()
        expect(late.when(candidate, now), `${late.id} must match`).not.toBeNull()
        const winner = evaluateThread(candidate, now).row
        expect(ids.indexOf(winner.id), `${winner.id} won over ${early.id} and ${late.id}`).toBeLessThanOrEqual(i)
      }
    })
  }

  it('accounts for every pair: merge() builds some, HAND_BUILT the rest that one input can match, EXCLUSIVE the others', () => {
    expect(built.length + unbuildable.length).toBe(pairs.length)
    expect(Object.keys(HAND_BUILT).every((k) => unbuildable.includes(k))).toBe(true)
    const rest = unbuildable.filter((k) => HAND_BUILT[k] === undefined).sort()
    expect(rest).toEqual([...exclusivePairs.keys()].sort())
    expect(Object.keys(HAND_BUILT)).toHaveLength(63)
    expect(exclusivePairs.size).toBe(188)
    expect(built.length).toBe(184)
  })

  it('no exclusive pair has both rows match any of the sweep inputs, the minimal inputs or the hand-built inputs', () => {
    const list = [...exclusivePairs.keys()].map((k) => k.split('/').map((id) => ids.indexOf(id)))
    const inputs = [...Object.values(ROW_INPUT), ...Object.values(HAND_BUILT)]
    let seen = 0
    const check = (input: ThreadFactsInput): void => {
      const matched = THREAD_ROWS.map((r) => r.when(input, now) !== null)
      for (const [a, b] of list) if (matched[a ?? 0] === true && matched[b ?? 0] === true) throw new Error(`${ids[a ?? 0]} and ${ids[b ?? 0]} both match: ${exclusivePairs.get(`${ids[a ?? 0]}/${ids[b ?? 0]}`)}`)
      seen++
    }
    for (const input of inputs) check(input)
    for (const input of sweepInputs()) check(input)
    expect(seen).toBeGreaterThan(15_000)
  })
})
