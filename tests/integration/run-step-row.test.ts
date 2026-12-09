// docketship#3257: a needs-you card carries the Run step the thread wrote beside its brief, with its gate resolved from the PR it waits on.
import { describe, expect, it } from 'vitest'
import { runBlock, runCommentText, type RunRead, type RunStep } from '../../src/core/run-step.js'
import { decisionFor } from '../../src/core/decision.js'
import type { Presentation, RowState } from '../../src/core/model.js'
import { issueFacts, prSnapshot, rowFeed } from '../helpers/row-feed.js'

const REPO = 'acme/widgets'
const STEP: RunStep = {
  when: { kind: 'after-merge', pr: 91, base: 'develop' },
  where: { machine: 'Beta', repo: REPO, ref: 'develop', dir: 'infra', awsProfile: 'example-org' },
  command: 'pulumi up --stack prod',
  changes: 'the prod stack',
}
const state = { kind: 'idle', facts: { kind: 'needs-owner', need: 'answer', detail: 'run the deploy' } } as unknown as RowState
const pres = { section: 'needs-you', label: 'run the deploy', actions: [{ op: 'answer' }] } as unknown as Presentation

describe('decisionFor with a Run step (#3257)', () => {
  it('puts the step, its gate and the hub-built block on Decision.run: closed while the PR is open, open once it merged', () => {
    const closed = decisionFor(state, pres, { run: { step: STEP, prState: 'open' } satisfies RunRead })
    expect(closed.run).toEqual({ step: STEP, gate: { open: false, label: 'Waits on #91 merging into develop', waitsOn: 91 }, block: runBlock(STEP) })
    const open = decisionFor(state, pres, { run: { step: STEP, prState: 'merged' } })
    expect(open.run?.gate.open).toBe(true)
  })

  it('has no run field when the thread wrote no Run step', () => {
    expect(decisionFor(state, pres, {})).not.toHaveProperty('run')
    expect(decisionFor(state, pres, { run: null })).not.toHaveProperty('run')
  })
})

describe('a held PR whose thread wrote a Run step (#3257)', () => {
  it('shows the step on the row, gate closed while that PR is itself open', () => {
    const story = issueFacts(REPO, 30, { title: 'A story' })
    const pr = prSnapshot(REPO, 91, { closes: [story.key], files: ['infra/x.ts'], run: { step: STEP, prState: 'open' } })
    const feed = rowFeed({
      issues: [story], prs: [pr], policy: { [REPO]: { risk: 'low', mergeHold: { hold: [], holdPaths: ['infra/**'], labels: [] } } },
    })
    const row = feed.automation.row(`pr:${REPO}#91`)
    expect(row?.presentation.decision?.run?.gate).toEqual({ open: false, label: 'Waits on #91 merging into develop', waitsOn: 91 })
    expect(row?.presentation.decision?.run?.block).toContain('pulumi up --stack prod')
    expect(runCommentText(STEP)).toContain('docketship:run')
  })
})
