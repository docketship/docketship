// docketship#3208: a held PR that went red after its merge ask presents `Red since the merge ask: <reasons>; Fix runs` (#3204). `present()` does not see the Fix scan, so the hub
// rewrites that label from the row's fix note: a row the scan picks keeps `Fix runs`; a row the scan skips says `no Fix: <note>`, and a skip only a person clears returns to needs-you.
import { describe, expect, it } from 'vitest'
import { ACTION_SPEC } from '../../../src/core/action-spec.js'
import { cardContractProblems } from '../../../src/core/card-contract.js'
import { ACTION_GROUPS, type PrSnapshot } from '../../../src/core/model.js'
import { threadIdFor } from '../../../src/core/work.js'
import { PICKED_NOTE } from '../../../src/launch/autostart.js'
import { buildPageRows } from '../../../packages/hub/src/rows/page-rows.js'
import { issueFacts, prSnapshot, rowFeed, threadFacts } from '../../helpers/row-feed.js'

const REPO = 'acme/widgets'
const STORY = `story:${REPO}#30`
const PR = `pr:${REPO}#91`
const THREAD = threadIdFor(STORY, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
const POLICY = { [REPO]: { risk: 'low' as const, mergeHold: { hold: [], holdPaths: ['infra/**'], labels: [] } } }

function heldRow(note: string | null, prOver: Partial<PrSnapshot> = { mergeable: 'CONFLICTING' }, ending = 'WAITING ON JAMES: merge hold touches infra/**') {
  const story = issueFacts(REPO, 30, { title: 'A story' })
  const pr = prSnapshot(REPO, 91, { title: 'feat: widgets', headSha: 'headsha1', closes: [story.key], files: ['infra/x.ts'], ...prOver })
  const thread = threadFacts(THREAD, {
    runs: [{ status: 'completed', ordinal: 1, requestedAt: '2026-10-09T11:55:00.000Z', runId: null }],
    messages: [{ id: 'm1', role: 'assistant', createdAt: '2026-10-09T11:59:00.000Z', text: `PR is green.\n${ending}`, streaming: false, createdBy: null }],
  })
  const feed = rowFeed({ issues: [story], prs: [pr], threads: [thread], policy: POLICY })
  const sources = feed.pageRows.sources()
  if (sources === null) throw new Error('no sources')
  const rows = buildPageRows({
    rows: feed.pageRows.rows(), github: sources.github, project: () => '', threadUrlFor: () => null, laggingRepos: new Set(), now: sources.at,
    fixNoteFor: (key) => (key === PR ? note : null),
  })
  const built = rows.find((r) => r.key === PR)
  if (built === undefined) throw new Error('no PR row')
  return built
}

describe('a held-red row the Fix scan picks', () => {
  it.each([[null], [PICKED_NOTE]])('keeps `Fix runs` for the fix note %s', (note) => {
    const row = heldRow(note)
    expect(row.presentation.label).toBe('Red since the merge ask: merge conflict; Fix runs')
    expect(row.presentation.section).toBe('waiting')
  })
})

describe('a held-red row the Fix scan skips for a reason that clears itself', () => {
  it.each(['bridge full 3 of 3', 'autostart hourly budget spent', 'waiting on an overlapping auto-merge', 'Fix already launched on this head sha', 'stacked on an open PR', 'Fix settled with no push'])(
    'names the note and stays out of needs-you: %s',
    (note) => {
      const row = heldRow(note)
      expect(row.presentation.label).toBe(`Red since the merge ask: merge conflict; no Fix: ${note}`)
      expect(row.presentation.section).toBe('waiting')
      expect(row.presentation.actions.map((a) => a.op)).not.toContain('merge')
    },
  )
})

describe('a held-red row whose Fix waits on its closing story', () => {
  // The story's own row asks its decision, and a Fix on this PR cannot clear it, so the PR stays out of needs-you.
  it.each(['story #30 needs-decision', 'story #30 needs James', 'story #30 blocked'])('names the note and stays in waiting: %s', (note) => {
    const row = heldRow(note)
    expect(row.presentation.label).toBe(`Red since the merge ask: merge conflict; no Fix: ${note}`)
    expect(row.presentation.section).toBe('waiting')
  })
})

describe('a held-red row whose Fix ended WAITING ON merge', () => {
  // docketship#3224: `waitingOnPr` must not relabel a held-red row; its tail would read `Fix runs`.
  it('names the note, never says Fix runs, and stays in waiting', () => {
    const note = 'Fix ended WAITING ON merge: PR #1864 first'
    const row = heldRow(note)
    expect(row.presentation.label).toBe(`Red since the merge ask: merge conflict; no Fix: ${note}`)
    expect(row.presentation.section).toBe('waiting')
  })
})

describe('a held-red row the Fix scan skips for a reason only a person clears', () => {
  it.each(['PR #91 ready-for-human', 'story #30 standing', '3 Fix launches spent', '3 conflict-only Fix launches in a row', 'Fix ended WAITING ON james: press Merge'])(
    'names the note and returns to needs-you: %s',
    (note) => {
      const row = heldRow(note)
      expect(row.presentation.label).toBe(`Red since the merge ask: merge conflict; no Fix: ${note}`)
      expect(row.presentation).toMatchObject({ section: 'needs-you', need: 'fix' })
      expect(row.presentation.actions.map((a) => a.op)).not.toContain('merge')
      expect(row.presentation.actions.map((a) => a.op)).toContain(row.presentation.primary)
    },
  )
})

// docketship#3525: the row reaches needs-you after `present()` ran, so it needs what every needs-you row gets there: `discuss` (docketship#3266) and a card.
describe('a held-red row that returns to needs-you', () => {
  it.each(['PR #91 ready-for-human', '3 Fix launches spent', 'Fix ended WAITING ON james: press Merge'])('offers Discuss in T3 once, in the thread group, with a card that meets the contract: %s', (note) => {
    const { presentation } = heldRow(note)
    expect(presentation.section).toBe('needs-you')
    const ops = presentation.actions.map((a) => a.op)
    expect(ops.filter((op) => op === 'discuss')).toHaveLength(1)
    const groups = ops.map((op) => ACTION_GROUPS.indexOf(ACTION_SPEC[op].group))
    expect(groups).toEqual([...groups].sort((a, b) => a - b))
    const { decision } = presentation
    if (decision === undefined) throw new Error('no decision')
    expect(cardContractProblems(decision, presentation.actions)).toEqual([])
    expect(decision.pick).toBe('reply')
  })
})

// docketship#4291: the card of a held-red row names each reason in words. This row's only reason is a conflict, so nothing on the card calls its checks red.
describe('a held-red row whose only reason is a conflict', () => {
  it('names a merge conflict in the question, why and reply, and never says the checks are red', () => {
    const { decision } = heldRow('3 Fix launches spent').presentation
    const reply = decision?.options.find((o) => o.op === 'reply')
    if (decision === undefined || reply === undefined) throw new Error('no reply option')
    for (const said of [decision.question, decision.why, reply.text]) expect(said).toMatch(/merge conflict/i)
    const card = [decision.question, decision.why, decision.recommendation, reply.label, reply.outcome, reply.text].join('\n')
    expect(card).not.toMatch(/checks (are|is) red|red checks/i)
    expect(reply.label).toBe('Resolve the conflict, then ask again')
  })
})

describe('a red row whose thread asked about something else', () => {
  it('keeps its label whatever the fix note says', () => {
    const row = heldRow('3 Fix launches spent', { mergeable: 'CONFLICTING' }, 'WAITING ON JAMES: add the secret in repo settings (Claude has no admin access)')
    expect(row.presentation.label).not.toMatch(/Red since the merge ask|no Fix/)
  })
})
