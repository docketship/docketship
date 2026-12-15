// An epic whose verify thread passed stays open while an `owner:` Done-when item is unaccepted. The card asks the owner to accept each item.
import { describe, expect, it } from 'vitest'
import { decisionFor } from '../../../src/core/decision.js'
import { deriveRows } from '../../../src/core/derive.js'
import { DEFAULT_REPO_POLICY, OWNER_WAIT, type IssueFacts, type LaunchRecord, type Presentation, type RowState, type Sources, type ThreadFacts } from '../../../src/core/model.js'
import { acceptedItemComment } from '../../../src/core/review-items.js'
import { present } from '../../../src/core/present.js'
import { threadIdFor } from '../../../src/core/work.js'
import { issueFactsFromGraph } from '../../../packages/hub/src/github-read/github-source.js'
import type { Graph, GraphIssue } from '../../../src/producer/issue-graph/schema.js'

const REPO = 'acme/app'
const KEY = `epic:${REPO}#165`
const NOW = new Date('2026-12-14T12:00:00.000Z')
const iso = (minutes: number): string => new Date(NOW.getTime() - minutes * 60_000).toISOString()
const PASSED = 'Every item holds.\nWAITING ON OWNER: epic verification passed (docketship closes the epic unless a hold keeps it for the owner)'
const ITEM_A = 'the supplier downloads the large object and the times go on the issue'
const ITEM_B = 'the last two releases are uploaded through the transfer page'

const graphIssue = (number: number, change: Partial<GraphIssue> = {}): GraphIssue => ({
  number, title: `Issue ${number}`, state: 'OPEN', stateReason: null, body: '## Done when\n- `test:` it works\n', url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: '2026-12-13T00:00:00Z', createdAt: '2026-12-01T00:00:00Z', labels: [], parent: null, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [], ...change,
})

const bodyOf = (...items: string[]): string => `## Done when\n\n${items.map((i) => `- \`owner:\` ${i}`).join('\n')}\n\n## Won't\n\n- no more\n`

function epicFacts(items: string[], comments: string[] = []): IssueFacts {
  const graph: Graph = { repo: REPO, defaultBranch: 'develop', issues: [graphIssue(165, { labels: ['epic'], body: bodyOf(...items), comments })] }
  const found = issueFactsFromGraph(graph, { now: NOW }).find((f) => f.number === 165)
  if (found === undefined) throw new Error('no epic facts')
  return found
}

describe('the hub reads the unaccepted owner items of an open epic', () => {
  it('fills the item texts that accept-item records, and leaves out an accepted one', () => {
    const facts = epicFacts([ITEM_A, ITEM_B])
    expect(facts.openOwnerItems).toBe(2)
    const texts = facts.openOwnerItemTexts ?? []
    expect(texts).toHaveLength(2)
    expect(texts[0]).toContain(ITEM_A)
    expect(texts[1]).toBe(ITEM_B)
    expect(epicFacts([ITEM_A, ITEM_B], [acceptedItemComment(texts[0]!)]).openOwnerItemTexts).toEqual([ITEM_B])
  })

  // docketship#233: an epic whose Done-when item is tagged `the owner:` is read as an owner item, so its verify card offers Accept.
  it('reads a `the owner:` Done-when tag as an owner item', () => {
    const body = '## Done when\n\n- `the owner:` the tutorial and first-run walkthrough take a new user from install to one finished sample story.\n- `test:` it works\n\n## Won\'t\n\n- no more\n'
    const graph: Graph = { repo: REPO, defaultBranch: 'develop', issues: [graphIssue(165, { labels: ['epic'], body })] }
    const found = issueFactsFromGraph(graph, { now: NOW }).find((f) => f.number === 165)
    expect(found?.openOwnerItems).toBe(1)
    expect(found?.openOwnerItemTexts).toHaveLength(1)
    expect(found?.openOwnerItemTexts?.[0]).toContain('the tutorial and first-run walkthrough take a new user from install to one finished sample story.')
  })

  it('carries no texts for an epic with no owner item', () => {
    expect(epicFacts([]).openOwnerItemTexts ?? []).toEqual([])
  })
})

const waitingOn = (text: string): RowState => ({ kind: 'busy', work: { kind: 'ended', ending: { kind: 'waiting-on', text, wait: { kind: OWNER_WAIT } } }, facts: { kind: 'needs-owner', need: 'verify', detail: 'held for the owner: the epic has an unaccepted owner: Done-when item' } }) as unknown as RowState
const pres = (...ops: string[]): Presentation => ({ section: 'needs-you', label: 'x', actions: ops.map((op) => ({ op })) }) as unknown as Presentation
const VERIFIED = 'epic verification passed (docketship closes the epic unless a hold keeps it for the owner)'

describe('decisionFor on an epic whose verify thread passed', () => {
  it('asks to accept the one owner item, offers Accept first and keeps Reply', () => {
    const d = decisionFor(waitingOn(VERIFIED), pres('reply', 'settle', 'accept-item'), { ownerItems: [ITEM_A] })
    expect(d.question).toBe(`Accept this item so docketship can close the epic? "${ITEM_A}"`)
    expect(d.why).toBe('The verify thread checked every Done-when item against develop and posted its evidence on the epic. Each item here is one only you can confirm, so the epic stays open until you accept it.')
    expect(d.options[0]).toEqual({ op: 'accept-item', label: 'Accept', outcome: 'post your acceptance on the epic; docketship closes it on its next pass', text: ITEM_A })
    expect(d.options.map((o) => o.op)).toEqual(['accept-item', 'reply', 'settle'])
  })

  it('shows an item without the next bullet the parser left on it, and sends the raw text', () => {
    const d = decisionFor(waitingOn(VERIFIED), pres('reply', 'settle', 'accept-item'), { ownerItems: [`${ITEM_A}\n-`, ITEM_B] })
    expect(d.question).toBe(`Accept these 2 items so docketship can close the epic? 1. "${ITEM_A}" 2. "${ITEM_B}"`)
    expect(d.options[0]).toEqual(expect.objectContaining({ op: 'accept-item', text: `${ITEM_A}\n-` }))
  })

  it('names each item and offers one Accept per item when several wait', () => {
    const d = decisionFor(waitingOn(VERIFIED), pres('reply', 'settle', 'accept-item'), { ownerItems: [ITEM_A, ITEM_B] })
    expect(d.question).toContain('Accept these 2 items so docketship can close the epic?')
    expect(d.question).toContain(ITEM_A)
    expect(d.question).toContain(ITEM_B)
    expect(d.options.filter((o) => o.op === 'accept-item')).toEqual([
      expect.objectContaining({ label: 'Accept item 1', text: ITEM_A }),
      expect.objectContaining({ label: 'Accept item 2', text: ITEM_B }),
    ])
  })

  it('keeps the old card when the epic has no unaccepted owner item', () => {
    const d = decisionFor(waitingOn(VERIFIED), pres('reply', 'settle'), {})
    expect(d.options.map((o) => o.op)).toEqual(['reply', 'settle'])
    expect(d.question).not.toContain('Accept')
  })

  it('keeps the old card when the thread did not report a passed verification', () => {
    const d = decisionFor(waitingOn('press Merge on PR 7'), pres('reply', 'settle', 'accept-item'), { ownerItems: [ITEM_A] })
    expect(d.options.map((o) => o.op)).not.toContain('accept-item')
  })

  it('writes the owner in the second person on a thread waiting on the owner', () => {
    const d = decisionFor(waitingOn('press Merge on PR 7'), pres('reply', 'settle'), {})
    expect(d.why).toBe("The thread's last run ended waiting on you for the step its message names.")
    const held = { kind: 'busy', work: { kind: 'ended', ending: { kind: 'waiting-on', text: 'Review the PR', wait: { kind: OWNER_WAIT } } }, facts: { kind: 'needs-review', holds: ['touches infra/**'] } } as unknown as RowState
    expect(decisionFor(held, pres('reply', 'settle'), {}).why).toBe('A merge hold on infra/** makes this step yours, and the thread stopped until it is done.')
  })
})

describe('an epic row whose verify thread passed', () => {
  const thread: ThreadFacts = {
    threadId: threadIdFor(KEY, 'u1'), createdAt: iso(30), updatedAt: iso(1), settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: null, branch: null, relationshipToParent: null, parentThreadId: null,
    pullRequests: [], runs: [{ status: 'completed', ordinal: 1, requestedAt: iso(30), runId: null }], messages: [{ id: 'm1', role: 'assistant', createdAt: iso(6), text: PASSED, streaming: false, createdBy: null }], openUserInput: null, subagents: [],
  }
  const launch: LaunchRecord = {
    threadId: thread.threadId, subjectKey: KEY, kind: 'verify', commandId: 'c1', attempts: 1, branch: null, createdAt: iso(31), attemptedAt: iso(31), sentAt: null, step: 'worktree', errorCode: null, errorText: null, dismissedAt: null,
  }
  const rowOf = (items: string[]) => {
    const sources: Sources = {
      github: { issues: [epicFacts(items)], prs: [], envs: [], problem: null }, t3: { threads: [thread], problem: null }, ledger: { launches: [launch], adopted: {}, snoozes: [], automation: [] }, policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY } } },
    }
    const row = deriveRows(sources, NOW).rows.find((r) => r.key === KEY)
    if (row === undefined) throw new Error('no epic row')
    return row
  }

  it('asks the owner to accept its owner item from the card, and lists accept-item as a row action', () => {
    const row = rowOf([ITEM_A])
    expect(row.presentation.section).toBe('needs-you')
    expect(row.presentation.actions.map((a) => a.op)).toContain('accept-item')
    expect(row.presentation.decision?.question).toBe(`Accept this item so docketship can close the epic? "${ITEM_A}"`)
    expect(row.presentation.decision?.options[0]).toMatchObject({ op: 'accept-item', text: ITEM_A })
  })

  it('offers no accept-item when the epic has no unaccepted owner item', () => {
    expect(rowOf([]).presentation.actions.map((a) => a.op)).not.toContain('accept-item')
  })

  it('lists accept-item from present() for a passed verification with owner items', () => {
    const state = waitingOn(VERIFIED)
    const p = present(state, { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false }, DEFAULT_REPO_POLICY, { kind: 'epic', decision: { ownerItems: [ITEM_A] } })
    expect(p.actions.map((a) => a.op)).toContain('accept-item')
  })
})
