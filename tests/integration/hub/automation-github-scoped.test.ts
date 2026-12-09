// docketship#2633 (reqts/hub-event-derive.md, rule 5): the github runner evaluates the subjects its feed names, the PR rows it still owes a merge on, and the live threads' subjects; it derives no row.
// 2,000 story rows, 3 of them changed: 3 evaluated, plus the standing set (the one auto PR row).
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { createGithubRunner } from '../../../packages/hub/src/automation-github.ts'
import type { RowBatch, RowFeed } from '../../../packages/hub/src/row-feed.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type IssueFacts, type PrSnapshot, type Row, type SubjectKey } from '../../../src/core/model.ts'
import { deriveRows } from '../../../src/core/derive.ts'
import { iso, MIN, pr as prFixture, REPO, T0 } from '../../helpers/runtime-fixtures.ts'

const ROWS = 2_000
const storyKey = (n: number): SubjectKey => `story:${REPO}#${n}`
const closed = (n: number): IssueFacts => ({
  key: storyKey(n), repo: REPO, number: n, kind: 'story', title: `Story ${n}`, url: `https://github.com/${REPO}/issues/${n}`, state: 'closed', stateReason: 'completed',
  createdAt: iso(-10 * 24 * 60 * MIN), updatedAt: iso(-60 * MIN), closedAt: iso(-10 * MIN), labels: [], marker: null, blockedBy: [], markerRefs: [], hasDoneWhen: true, lint: [], parked: [], questions: [], reviewItems: [],
  children: [], epic: null, dataFindings: [], closingPrs: [],
})
const PR_KEY = `pr:${REPO}#7`
/** A green PR that reads `auto` but whose merge window has not opened at T0: a standing candidate that is not yet due. */
const waitingPr = (): PrSnapshot => prFixture({ key: PR_KEY, checks: 'success', createdAt: iso(0), closes: [] })

interface Rig {
  runner: ReturnType<typeof createGithubRunner>
  evaluated: SubjectKey[][]
  lookups: SubjectKey[]
  onRows: Row[][]
  batches: RowBatch[]
  rows: Map<SubjectKey, Row>
}

function rig(): Rig {
  const issues = Array.from({ length: ROWS }, (_, i) => closed(i + 1))
  const prs = [waitingPr()]
  const github = { issues, prs, envs: [], problem: null }
  const ledger = { launches: [], adopted: {}, snoozes: [], automation: [] as AutomationRecord[] }
  const policy = { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autoMerge: true, risk: 'low' as const } } }
  const rows = new Map(deriveRows({ github, t3: { threads: [], problem: null }, ledger, policy }, new Date(T0)).rows.map((row) => [row.key, row]))
  const lookups: SubjectKey[] = []
  const batches: RowBatch[] = []
  const feed: RowFeed = { take: async () => batches.shift() ?? { seed: false, subjects: new Set() }, settle: async () => undefined, rowOf: (key) => (lookups.push(key), rows.get(key)) }
  const evaluated: SubjectKey[][] = []
  const onRows: Row[][] = []
  const runner = createGithubRunner({
    rowFeed: feed,
    onEvaluate: (subjects) => evaluated.push([...subjects].sort()),
    onRows: (seen) => onRows.push([...seen]),
    threads: { list: async () => [], command: async () => ({}) },
    github: () => ({ github, graphs: [] }),
    ledger: () => ledger,
    policy: () => policy,
    automation: { record: async () => undefined, mark: async () => undefined },
    claims: null,
    holds: async () => true,
    gh: { run: async () => ({ stdout: '[]', stderr: '' }) },
    reviewed: { get: () => undefined, has: () => false, mark: () => undefined },
    repoFile: async () => null,
    readBack: async () => ({ failed: [] }),
    inputs: { pendingRequests: () => new Set(), writableEpicIds: () => false, knownEpics: () => undefined, postMergeTrigger: async () => undefined, recoverStaleChecks: async () => undefined },
    now: () => new Date(T0),
    newId: (() => { let n = 0; return () => `cmd-${++n}` })(),
    warn: () => undefined,
  })
  return { runner, evaluated, lookups, onRows, batches, rows }
}

describe('the github runner reads only the rows its feed names (docketship#2633)', () => {
  it('evaluates 3 changed subjects plus the standing auto PR row of 2,001 rows, and asks the feed for no other row', async () => {
    const r = rig()
    expect(r.rows.get(PR_KEY)?.state.facts.kind, 'the fixture PR reads auto').toBe('auto')
    expect(r.rows.size).toBe(ROWS + 1)
    // First take: the seed names every row; the runner evaluates all of them once and learns its standing set from it.
    r.batches.push({ seed: true, subjects: new Set(r.rows.keys()) })
    await r.runner.pass()
    expect(r.evaluated.at(-1)?.length).toBe(ROWS + 1)

    const changed = new Set<SubjectKey>([1, 2, 3].map(storyKey))
    r.evaluated.length = 0
    r.lookups.length = 0
    r.onRows.length = 0
    r.batches.push({ seed: false, subjects: changed })
    await r.runner.pass()
    expect(new Set(r.evaluated.flat())).toEqual(new Set([...changed, PR_KEY]))
    expect(new Set(r.lookups)).toEqual(new Set([...changed, PR_KEY]))
    // The merge-stalled hook receives the standing auto PR rows, not every row.
    expect(r.onRows.flat().map((row) => row.key)).toEqual([PR_KEY])
  })

  it('evaluates only the standing set when the feed names nothing', async () => {
    const r = rig()
    r.batches.push({ seed: true, subjects: new Set(r.rows.keys()) })
    await r.runner.pass()
    r.evaluated.length = 0
    await r.runner.pass()
    expect(r.evaluated.flat()).toEqual([PR_KEY])
  })

  it('drops a PR from the standing set once its row stops reading auto', async () => {
    const r = rig()
    r.batches.push({ seed: true, subjects: new Set(r.rows.keys()) })
    await r.runner.pass()
    const row = r.rows.get(PR_KEY)!
    r.rows.set(PR_KEY, { ...row, state: { ...row.state, facts: { kind: 'waiting', detail: 'checks pending' } } } as unknown as Row)
    r.batches.push({ seed: false, subjects: new Set([PR_KEY]) })
    await r.runner.pass()
    r.evaluated.length = 0
    await r.runner.pass()
    expect(r.evaluated.flat()).toEqual([])
  })

  it('imports no function that derives or lists every row', () => {
    const source = readFileSync(new URL('../../../packages/hub/src/automation-github.ts', import.meta.url), 'utf8')
    expect(source).not.toMatch(/deriveRows/)
    expect(source).not.toMatch(/createRowCache/)
  })
})
