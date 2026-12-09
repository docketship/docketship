// docketship#4481: a post-merge run that waits on the owner's deploy (record `waiting`, docketship#4415) shows as a needs-you card on the story row that holds the Run step,
// for an open story and for a closed one. The card names the repo, the PR and the Run step and carries the Run box, so the output can be sent from it.
import { describe, expect, it } from 'vitest'
import { deployWaitsOf } from '../../../src/core/deploy-wait.js'
import type { AutomationRecord, IssueFacts } from '../../../src/core/model.js'
import type { RunRead } from '../../../src/core/run-step.js'
import { buildPageRows } from '../../../packages/hub/src/rows/page-rows.js'
import { issueFacts, prSnapshot, rowFeed } from '../../helpers/row-feed.js'

const REPO = 'acme/app'
const SHA = 'f31b080'.padEnd(40, '0')
const POLICY = { [REPO]: { risk: 'low' as const } }

const run: RunRead = {
  step: { when: { kind: 'after-merge', pr: 40, base: 'develop' }, where: { machine: 'deploy-host', repo: REPO, ref: 'develop', dir: 'infra' }, command: 'pulumi up --stack prod', changes: 'the prod stack' },
  prState: 'merged',
}

const intent = (over: Partial<AutomationRecord> = {}): AutomationRecord => ({ threadId: `pr:${REPO}#40`, rule: 'post-merge-intent', key: SHA, value: JSON.stringify({ repo: REPO, pr: 40, repoDir: '/repo/app' }), at: '2026-11-27T08:00:00Z', ...over })
const record = (value: string | null, at = '2026-11-27T08:01:00Z'): AutomationRecord => ({ threadId: `pr:${REPO}#40`, rule: 'post-merge', key: SHA, value, at })
const waitingRecords = [intent(), record(null), record('waiting')]
const recordsOf = (automation: AutomationRecord[]) => (subject: string): AutomationRecord[] => automation.filter((r) => r.threadId === subject)

const story = (over: Partial<IssueFacts> = {}): IssueFacts => issueFacts(REPO, 8, { title: 'Ship the app', labels: ['approved'], run, ...over })
const closedStory = (): IssueFacts => story({ state: 'closed', stateReason: 'completed', closedAt: '2026-11-27T08:00:00Z' })

function cardOf(issues: IssueFacts[], automation: AutomationRecord[]) {
  const feed = rowFeed({ issues, prs: [prSnapshot(REPO, 40, { closes: issues.map((i) => i.key) })], threads: [], policy: POLICY })
  const sources = feed.pageRows.sources()
  if (sources === null) throw new Error('no sources')
  const rows = buildPageRows({
    rows: feed.pageRows.rows(), github: sources.github, project: () => '', threadUrlFor: () => null, laggingRepos: new Set(), now: sources.at,
    viewer: { login: 'example-owner', role: 'maintainer' },
    deployWaits: deployWaitsOf({ issues: sources.github.issues, recordsOf: recordsOf(automation) }),
  })
  return rows.find((r) => r.key === `story:${REPO}#8`)
}

describe('deployWaitsOf', () => {
  it('maps the story whose Run step names the PR of a waiting merge sha', () => {
    const waits = deployWaitsOf({ issues: [story()], recordsOf: recordsOf(waitingRecords) })
    expect([...waits.keys()]).toEqual([`story:${REPO}#8`])
    expect(waits.get(`story:${REPO}#8`)).toMatchObject({ repo: REPO, pr: 40, mergeSha: SHA, run })
  })

  it('maps a closed story as well', () => {
    expect([...deployWaitsOf({ issues: [closedStory()], recordsOf: recordsOf(waitingRecords) }).keys()]).toEqual([`story:${REPO}#8`])
  })

  it('docketship#4536: maps the story whose Run step writes the repo in another case than the intent', () => {
    const upper: RunRead = { ...run, step: { ...run.step, where: { ...run.step.where, repo: 'ACME/APP' } } }
    const waits = deployWaitsOf({ issues: [story({ run: upper })], recordsOf: recordsOf(waitingRecords) })
    expect([...waits.keys()]).toEqual([`story:${REPO}#8`])
    expect(waits.get(`story:${REPO}#8`)).toMatchObject({ repo: REPO, pr: 40, mergeSha: SHA, run: upper })
  })

  it('maps nothing once the merge sha recorded ok, none or escalated', () => {
    for (const outcome of ['ok', 'none', 'escalated']) expect(deployWaitsOf({ issues: [story()], recordsOf: recordsOf([...waitingRecords, record(outcome)]) }).size).toBe(0)
  })

  it('maps nothing for a sha that never waited', () => {
    expect(deployWaitsOf({ issues: [story()], recordsOf: recordsOf([intent(), record(null), record('failed')]) }).size).toBe(0)
  })

  it('maps nothing when the Run step names another PR, or runs now', () => {
    const other: RunRead = { ...run, step: { ...run.step, when: { kind: 'after-merge', pr: 41, base: 'develop' } } }
    const now: RunRead = { ...run, step: { ...run.step, when: { kind: 'now', sha: 'abcdef1' } } }
    expect(deployWaitsOf({ issues: [story({ run: other }), story({ run: now })], recordsOf: recordsOf(waitingRecords) }).size).toBe(0)
  })
})

describe('the page row of a story whose post-merge run waits on a deploy', () => {
  for (const [name, issue] of [['an open story', story()], ['a closed story', closedStory()]] as const) {
    it(`is a needs-you card with the Run box for ${name}`, () => {
      const row = cardOf([issue], waitingRecords)
      expect(row?.presentation.section).toBe('needs-you')
      const decision = row?.presentation.decision
      expect(decision?.question).toContain(`${REPO}#40`)
      expect(decision?.why).toContain('pulumi up --stack prod')
      expect(decision?.why).toContain(SHA.slice(0, 7))
      expect(decision?.run?.step.command).toBe('pulumi up --stack prod')
      expect(decision?.run?.gate.open).toBe(true)
    })
  }

  it('opens the Run gate when the mirror holds no state for the merged PR', () => {
    const row = cardOf([story({ run: { ...run, prState: null } })], waitingRecords)
    expect(row?.presentation.decision?.run?.gate.open).toBe(true)
  })

  it('shows no deploy card without a waiting record', () => {
    const row = cardOf([story()], [intent(), record(null)])
    expect(row?.presentation.decision?.run).toBeUndefined()
  })

  it('leaves a snoozed story on its own card', () => {
    const feed = rowFeed({ issues: [story()], prs: [], threads: [], policy: POLICY })
    const sources = feed.pageRows.sources()
    if (sources === null) throw new Error('no sources')
    const base = feed.pageRows.rows().find((r) => r.key === `story:${REPO}#8`)
    if (base === undefined) throw new Error('no story row')
    const snoozed = { ...base, annotations: { ...base.annotations, snoozed: { until: '2026-12-01T00:00:00Z', reason: null } } }
    const rows = buildPageRows({ rows: [snoozed], github: sources.github, project: () => '', threadUrlFor: () => null, laggingRepos: new Set(), now: sources.at, viewer: { login: 'example-owner', role: 'maintainer' }, deployWaits: deployWaitsOf({ issues: sources.github.issues, recordsOf: recordsOf(waitingRecords) }) })
    expect(rows[0]?.presentation.decision?.run).toBeUndefined()
  })
})

