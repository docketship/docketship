// A red PR whose Fix waits on its story's decision must not deadlock the needs-you list: the story asks the decision, and the PR waits on the story.
// A red PR whose automatic Fix runs are spent asks the owner without picking Fix, and names the failing checks.
import { describe, expect, it } from 'vitest'
import { STORY_ROWS, evaluateStory } from '../../../packages/core/src/index.ts'
import { decisionFor } from '../../../src/core/decision.js'
import { storyFacts } from '../../helpers/story-oracle.js'
import type { PrSnapshot, Presentation, RowState } from '../../../src/core/model.js'
import { redDecision, waitingOnStory } from '../../../src/core/red-card.js'
import { buildPageRows } from '../../../packages/hub/src/rows/page-rows.js'
import { issueFacts, prSnapshot, rowFeed } from '../../helpers/row-feed.js'
import { issue, now, policy } from '../story-table/helpers.ts'

const REPO = 'acme/widgets'
const STORY = `story:${REPO}#959`
const PR = `pr:${REPO}#1156`
const PARKED = 'Ship the new solver behind a flag, or replace the old one outright? Claude recommends the flag, because the old solver still serves two customers.'

function build(storyLabels: string[], parked: string[], note: string | null, prOver: Partial<PrSnapshot> = {}) {
  const story = issueFacts(REPO, 959, { title: 'A story', labels: storyLabels, parked })
  const pr = prSnapshot(REPO, 1156, { title: 'feat: solver', closes: [story.key], checks: 'failure', failingChecks: [{ name: 'test (unit)', signature: 'failure' }], ...prOver })
  const feed = rowFeed({ issues: [story], prs: [pr] })
  const sources = feed.pageRows.sources()
  if (sources === null) throw new Error('no sources')
  const rows = buildPageRows({
    rows: feed.pageRows.rows(), github: sources.github, project: () => '', threadUrlFor: () => null, laggingRepos: new Set(), now: sources.at,
    fixNoteFor: (key) => (key === PR ? note : null),
  })
  const find = (key: string) => {
    const row = rows.find((r) => r.key === key)
    if (row === undefined) throw new Error(`no row ${key}`)
    return row
  }
  return { story: find(STORY), pr: find(PR) }
}

describe('A: a story whose needs-decision label holds its own red PR', () => {
  it('reads needs-owner/answer over in-review, in the code and in the story table, and asks its parked question', () => {
    const facts = issue({ labels: ['needs-decision'], parked: [PARKED], closingPrs: [{ repo: 'o/r', number: 7, url: 'https://github.com/o/r/pull/7' }] })
    const code = storyFacts(facts, policy(), now).disposition
    expect(code).toEqual({ kind: 'needs-owner', need: 'answer', detail: PARKED })
    const { row, disposition } = evaluateStory({ issue: facts, policy: policy() }, now)
    expect(disposition).toEqual(code)
    expect(row.to).toBe('Answer')
    expect(STORY_ROWS.findIndex((r) => r.id === row.id)).toBeLessThan(STORY_ROWS.findIndex((r) => r.id === 'in-review'))
  })

  it('without a parked question still reads answer, naming the label', () => {
    const facts = issue({ labels: ['needs-decision'], closingPrs: [{ repo: 'o/r', number: 7, url: 'https://github.com/o/r/pull/7' }] })
    expect(storyFacts(facts, policy(), now).disposition).toEqual({ kind: 'needs-owner', need: 'answer', detail: 'needs-decision label' })
  })

  it.each(['story #959 needs-decision', 'story #959 needs owner'])('on the page, the story is a needs-you answer card and the PR waits on it (note %j)', (note) => {
    const { story, pr } = build(['needs-decision'], [PARKED], note)
    expect(story.presentation).toMatchObject({ section: 'needs-you', need: 'answer' })
    expect(story.presentation.decision?.question).toBe(PARKED)
    expect(pr.presentation.section).not.toBe('needs-you')
    expect(pr.presentation).not.toHaveProperty('need')
    expect(pr.presentation.decision?.pick).toBeUndefined()
    expect(pr.presentation.primary).not.toBe('fix')
    expect(pr.presentation.label).toBe('Red, waits on story #959: checks failing')
  })

  it('a blocked story holds its PR the same way: the PR leaves needs-you', () => {
    const state = { kind: 'idle', facts: { kind: 'red', why: ['checks'] }, t3: 'ok' } as unknown as RowState
    const p = { section: 'needs-you', need: 'fix', primary: 'fix', label: 'Red: checks failing', actions: [{ op: 'fix' }, { op: 'open-pr' }], decision: { question: 'q', why: 'w', options: [], pick: 'fix' } } as unknown as Presentation
    expect(waitingOnStory(p, state, 'story #12 blocked')).toMatchObject({ section: 'waiting', primary: 'open-pr', label: 'Red, waits on story #12 (blocked): checks failing' })
    // A held story keeps its card: granting a budget or lifting the hold is the owner's step on this row.
    expect(waitingOnStory(p, state, 'story #1725 held: its hour budget ran out (196.5 of 72 hours)')).toBeNull()
    expect(waitingOnStory(p, state, 'story #652 held')).toBeNull()
  })

  it('a story-wait card on a decision never picks fix', () => {
    const p = { section: 'needs-you', need: 'fix', primary: 'fix', label: 'Red: checks failing', actions: [{ op: 'fix' }, { op: 'close-pr' }, { op: 'open-issue' }] } as unknown as Presentation
    expect(redDecision(p, 'story #959 needs-decision').pick).toBeUndefined()
    expect(redDecision(p, 'story #959 needs owner').pick).toBeUndefined()
  })
})

describe('B: a red PR whose automatic Fix runs are spent', () => {
  const p = { section: 'needs-you', need: 'fix', primary: 'fix', label: 'Red: checks failing', actions: [{ op: 'fix' }, { op: 'close-pr' }, { op: 'open-pr' }, { op: 'discuss' }] } as unknown as Presentation
  const state = { kind: 'idle', facts: { kind: 'red', why: ['checks'], failing: [{ name: 'test (unit)', line: null }, { name: 'lint', line: null }] }, t3: 'ok' } as unknown as RowState

  it.each(['3 Fix launches spent', 'Fix settled with no push', 'checks rerun once, still red', 'Fix retried on new base, no push'])('%j: no fix pick, names the failing checks, Fix is a manual run', (note) => {
    const d = decisionFor(state, p, { fixNote: note })
    expect(d.pick).toBeUndefined()
    expect(d.question).toContain('test (unit)')
    expect(d.question).toContain('lint')
    expect(d.question).not.toMatch(/Fix again\?$/)
    expect(d.options.map((o) => o.op)).toEqual(['fix', 'close-pr'])
    expect(d.options[0]!.label).toBe('Run Fix by hand')
  })

  it('falls back to the red reasons when the snapshot names no check', () => {
    const bare = { ...state, facts: { kind: 'red', why: ['checks'] } } as unknown as RowState
    const d = decisionFor(bare, p, { fixNote: 'Fix settled with no push' })
    expect(d.question).toContain('checks failing')
    expect(d.pick).toBeUndefined()
  })

  it('on the page, the spent card names the check and picks nothing', () => {
    const { pr } = build([], [], '3 Fix launches spent')
    expect(pr.presentation.section).toBe('needs-you')
    expect(pr.presentation.decision?.pick).toBeUndefined()
    expect(pr.presentation.decision?.question).toContain('test (unit)')
  })
})
