// docketship#2035: storyState (the table) equals storyDisposition (tests/helpers/story-oracle.ts) on every input the repo's tests give storyFacts, plus generated combinations.
// storyDisposition is private to the oracle, so the comparison goes through storyFacts(...).disposition, which returns it unchanged.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { STORY_ROWS, evaluateStory, storyStateName } from '../../../packages/core/src/index.ts'
import { storyFacts } from '../../helpers/story-oracle.js'
import { DEFAULT_REPO_POLICY, type DataFinding, type IssueFacts, type IssueRef, type Marker, type PrRef, type RepoPolicy, type ReviewItem } from '../../../src/core/model.js'
import { issue, now } from './helpers.ts'
import { SWEEP_TIMEOUT_MS } from '../../helpers/sweep-timeout.ts'

interface Captured {
  issue: {
    state: 'open' | 'closed'; stateReason: string | null; labels: string[]; marker: Marker | null; blockedBy: IssueRef[]; markerRefs: IssueRef[]; hasDoneWhen: boolean; lint: string[]
    parked: string[]; questions: string[]; reproPosted: boolean | null; reviewItems: ReviewItem[]; dataFindings: DataFinding[]; closingPrs: number[]
  };
  policy: Pick<RepoPolicy, 'storyDefault' | 'approvalLabels' | 'holds'>;
  /** Where `now` fell against a deferred marker's end: before it holds, after it falls through. Null: no deferred marker with a valid date. */
  deferred: 'before' | 'after' | null;
}

const prRef = (n: number): PrRef => ({ repo: 'o/r', number: n, url: `https://github.com/o/r/pull/${n}` })

function nowFor(c: Captured): Date {
  const until = c.issue.marker?.until
  if (c.deferred === null || until === null || until === undefined) return now
  const [y, m, d] = until.split('-').map(Number)
  const end = new Date(y ?? 0, (m ?? 1) - 1, (d ?? 1) + 1).getTime()
  return new Date(c.deferred === 'before' ? end - 1 : end)
}

const fromCaptured = (c: Captured): { input: IssueFacts; policy: RepoPolicy; at: Date } => ({
  input: issue({ ...c.issue, reproPosted: c.issue.reproPosted ?? undefined, closingPrs: c.issue.closingPrs.map(prRef) }),
  policy: { ...DEFAULT_REPO_POLICY, ...c.policy },
  at: nowFor(c),
})

const captured: Captured[] = readFileSync(new URL('../../fixtures/story-table/captured-story-inputs.jsonl', import.meta.url), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Captured)

const compare = (input: IssueFacts, policy: RepoPolicy, at: Date) => {
  const code = storyFacts(input, policy, at).disposition
  const { row, disposition } = evaluateStory({ issue: input, policy }, at)
  expect(disposition).toEqual(code)
  // The row that decided declares the state the disposition names.
  expect(storyStateName(disposition)).toBe(row.to)
  return storyStateName(code)
}

describe('storyState equals storyDisposition', () => {
  it('on every distinct input the existing tests give storyFacts (captured 2026-11-05 from tests/unit and tests/integration)', () => {
    expect(captured.length).toBeGreaterThanOrEqual(50)
    const seen = new Set<string>()
    for (const c of captured) {
      const { input, policy, at } = fromCaptured(c)
      seen.add(compare(input, policy, at))
    }
    // The captured inputs cover most states; the generated sweep below covers the rest.
    expect(seen.size).toBeGreaterThanOrEqual(10)
  })

  it('on a stride through every combination of the decision inputs, and every base state is reached', () => {
    const open: IssueRef = { ref: 'o/r#2', state: 'open' }
    const closedRef: IssueRef = { ref: 'o/r#2', state: 'closed' }
    const dims: Array<Array<Partial<IssueFacts>>> = [
      [
        {}, { state: 'closed' }, { state: 'closed', stateReason: 'NOT_PLANNED' }, { state: 'closed', reviewItems: [{ text: 'x', referencePath: null }] },
        { reviewItems: [{ text: 'x', referencePath: null }], marker: { status: 'done', rawStatus: 'done', reason: null, until: null, confirmedAt: null } },
        { reviewItems: [{ text: 'x', referencePath: null }], marker: { status: 'dropped', rawStatus: 'dropped', reason: null, until: null, confirmedAt: null } },
        { marker: { status: 'done', rawStatus: 'done', reason: null, until: null, confirmedAt: null } },
      ],
      [{}, { marker: { status: 'deferred', rawStatus: 'deferred', reason: null, until: '2026-11-10', confirmedAt: null } }, { marker: { status: 'deferred', rawStatus: 'deferred', reason: null, until: '2026-11-01', confirmedAt: null } },
        { marker: { status: 'deferred', rawStatus: 'deferred', reason: null, until: 'soon', confirmedAt: null } }, { marker: { status: 'deferred', rawStatus: 'deferred', reason: null, until: null, confirmedAt: null } }],
      [{}, { labels: ['on-hold'] }, { dataFindings: [{ code: 'cycle', text: 'c' }] }, { labels: ['ext'] }, { labels: ['ext', 'released'] }],
      [{}, { marker: { status: 'blocked', rawStatus: 'blocked', reason: 'w', until: null, confirmedAt: null } }, { marker: { status: 'blocked', rawStatus: 'blocked', reason: 'w', until: null, confirmedAt: null, refs: ['o/r#2'] }, markerRefs: [open] }, { marker: { status: 'blocked', rawStatus: 'blocked', reason: 'w', until: null, confirmedAt: null, refs: ['o/r#2'] }, markerRefs: [closedRef] },
        { marker: { status: 'blocked', rawStatus: 'blocked', reason: 'WAITING ON #2 (thread t1)', until: null, confirmedAt: null, refs: ['o/r#2'] }, markerRefs: [open] },
        { marker: { status: 'blocked', rawStatus: 'blocked', reason: 'WAITING ON #2 (thread t1)', until: null, confirmedAt: null, refs: ['o/r#2'] }, markerRefs: [closedRef] }],
      [{}, { blockedBy: [open] }, { blockedBy: [closedRef] }],
      [{}, { closingPrs: [prRef(7)] }, { closingPrs: [prRef(7)], marker: { status: 'ready', rawStatus: 'ready', reason: 'wake undelivered', until: null, confirmedAt: null } }],
      [{}, { labels: ['approved'] }, { labels: ['risk/security'] }, { labels: ['risk/security', 'approved'] }, { labels: ['agent-in-progress', 'compliance/x'] }],
      [{}, { parked: ['q'] }, { questions: ['q'] }, { labels: ['needs-decision'] }, { labels: ['needs-decision'], parked: ['q'] }, { marker: { status: 'needs-input', rawStatus: 'needs-input', reason: 'ask', until: null, confirmedAt: null } }],
      [{}, { labels: ['needs-review'] }, { marker: { status: 'needs-input', rawStatus: 'needs-review', reason: null, until: null, confirmedAt: null } }],
      [{}, { labels: ['defect'] }, { labels: ['defect'], reproPosted: true }],
      [{}, { hasDoneWhen: false }, { lint: ['bad'] }],
      [{}, { marker: { status: 'active', rawStatus: 'active', reason: null, until: null, confirmedAt: '2026-11-01T00:00:00.000Z' } }],
      // docketship#3289: the author is outside the trusted set, with and without a trusted actor's `approved`.
      [{}, { author: { login: 'mallory', isBot: false, association: 'NONE' } }, { author: { login: 'mallory', isBot: false, association: 'NONE' }, labels: ['approved'], approvedBy: { login: 'alice', isBot: false } }],
    ]
    const policies: RepoPolicy[] = [
      DEFAULT_REPO_POLICY,
      { ...DEFAULT_REPO_POLICY, storyDefault: 'proposed' },
      { ...DEFAULT_REPO_POLICY, holds: [{ labels: ['ext'], unless: 'released', waitingOn: 'outside' }] },
      { ...DEFAULT_REPO_POLICY, holds: [{ labels: ['ext'], unless: null, waitingOn: 'outside' }] },
    ]
    const merge = (parts: Array<Partial<IssueFacts>>): Partial<IssueFacts> => {
      const out: Partial<IssueFacts> = {}
      for (const part of parts) {
        const labels = [...(out.labels ?? []), ...(part.labels ?? [])]
        Object.assign(out, part, { labels })
      }
      return out
    }
    const choose = (i: number, acc: Array<Partial<IssueFacts>>, hit: (parts: Array<Partial<IssueFacts>>) => void): void => {
      const dim = dims[i]
      if (dim === undefined) return hit(acc)
      for (const option of dim) choose(i + 1, [...acc, option], hit)
    }
    const reached = new Set<string>()
    // The full product is about 51 million inputs; every STRIDE-th one (a prime, so it cycles through every dimension) is compared.
    const STRIDE = 1009
    let seen = 0
    let count = 0
    choose(0, [], (parts) => {
      for (const policy of policies) {
        if (seen++ % STRIDE !== 0) continue
        reached.add(compare(issue(merge(parts)), policy, now))
        count++
      }
    })
    expect(count).toBeGreaterThan(30_000)
    const produced = new Set(STORY_ROWS.filter((r) => r.phase === 'base').map((r) => r.to))
    expect([...reached].sort()).toEqual([...produced].sort())
  }, SWEEP_TIMEOUT_MS)

  // docketship#3494: the table's marker hold carries the status comment's stamp, as the facts function does.
  it('on a marker hold stamped with the status comment that wrote it', () => {
    const at = '2026-11-13T03:00:00Z'
    const held = issue({ marker: { status: 'blocked', rawStatus: 'blocked', reason: 'w', until: null, confirmedAt: null }, markerBy: { login: 'alex', at } })
    expect(compare(held, DEFAULT_REPO_POLICY, now)).toBe('HeldMarker')
    expect(evaluateStory({ issue: held, policy: DEFAULT_REPO_POLICY }, now).disposition).toEqual({ kind: 'held', why: { code: 'marker', text: 'w', by: 'alex', at } })
  })
})
