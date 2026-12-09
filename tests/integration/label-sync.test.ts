// docketship#820 at the label-sync boundary: the sync reads the held graphs and the derived rows, re-reads the live issue through `gh api`, and removes
// a label through `gh api .../labels/<name> -X DELETE`. Each removal lands in the row log.
import { describe, expect, it } from 'vitest'
import type { Row } from '../../src/core/model.js'
import { createLabelSync } from '../../src/github-writes/label-sync.js'
import type { Graph, GraphIssue } from '../../src/producer/issue-graph/schema.js'
import { fakeGitHub } from '../helpers/fakes/github.js'

const REPO = 'acme/widgets'
const HOUR = 3_600_000
const NOW = new Date('2026-10-25T12:00:00Z')
const ago = (hours: number): string => new Date(NOW.getTime() - hours * HOUR).toISOString()

const answeredBody = '## Parked\n\n- Which store?\n  - Answer: Postgres.\n\n## Done when\n\n- `test:` it works\n'
const openBody = '## Parked\n\n- Which store?\n  - Answer: Postgres.\n- Which region?\n\n## Done when\n\n- `test:` it works\n'
const movedBody = '## Parked\n\nNone.\n\n## Answered\n\n- Which store?\n  - Postgres.\n\n## Done when\n\n- `test:` it works\n'
const noParkedBody = '## Done when\n\n- `test:` it works\n'

const issue = (number: number, over: Partial<GraphIssue>): GraphIssue => ({
  number, title: `Issue ${number}`, state: 'OPEN', stateReason: null, body: noParkedBody, url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: ago(1), labels: [], parent: null, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [], ...over,
})

const idleRow = (number: number): Row =>
  ({ key: `story:${REPO}#${number}`, state: { kind: 'idle', t3: 'ok', facts: { kind: 'ready' } } }) as unknown as Row
const busyRow = (number: number): Row =>
  ({ key: `story:${REPO}#${number}`, state: { kind: 'busy', work: { kind: 'working', thread: { threadId: 't' }, lastActivityAt: ago(0) }, facts: { kind: 'ready' } } }) as unknown as Row

function harness(issues: GraphIssue[], rows: Row[]) {
  const calls: string[][] = []
  const logged: Array<{ subject: string; op: string; reason: string | undefined }> = []
  const gh = fakeGitHub({
    run: async (args) => {
      calls.push([...args])
      const number = Number(/issues\/(\d+)/.exec(args.join(' '))?.[1])
      const found = issues.find((i) => i.number === number)
      if (found === undefined) throw new Error('no such issue')
      if (args.includes('DELETE')) return ''
      return JSON.stringify({ body: found.body, state: found.state.toLowerCase(), labels: found.labels, updated_at: found.updatedAt })
    },
  })
  const graph: Graph = { repo: REPO, defaultBranch: 'main', issues }
  const sync = createLabelSync({
    graphs: () => [graph], rows: () => rows, gh, now: () => NOW,
    log: (subject, entry) => logged.push({ subject, op: entry.op, reason: entry.reason }), warn: () => undefined,
  })
  const deletes = (): string[] => calls.filter((c) => c.includes('DELETE')).map((c) => c.find((a) => a.includes('/labels/')) ?? '')
  return { sync, deletes, logged }
}

describe('needs-decision', () => {
  it('is removed when every Parked bullet has an answer', async () => {
    const h = harness([issue(1, { labels: ['needs-decision'], body: answeredBody })], [idleRow(1)])
    await h.sync.reconcile()
    expect(h.deletes()).toEqual([`repos/${REPO}/issues/1/labels/needs-decision`])
    expect(h.logged).toEqual([{ subject: `${REPO}#1`, op: 'remove-label', reason: 'needs-decision: every ## Parked bullet is answered' }])
  })

  it('is removed when the answer brief moved every bullet to ## Answered', async () => {
    const h = harness([issue(1, { labels: ['needs-decision'], body: movedBody })], [idleRow(1)])
    await h.sync.reconcile()
    expect(h.deletes()).toEqual([`repos/${REPO}/issues/1/labels/needs-decision`])
  })

  it('stays while a Parked bullet is open', async () => {
    const h = harness([issue(1, { labels: ['needs-decision'], body: openBody })], [idleRow(1)])
    await h.sync.reconcile()
    expect(h.deletes()).toEqual([])
  })

  it('stays when the body has no Parked section to show an answer', async () => {
    const h = harness([issue(1, { labels: ['needs-decision'], body: noParkedBody })], [idleRow(1)])
    await h.sync.reconcile()
    expect(h.deletes()).toEqual([])
  })
})

describe('agent-in-progress', () => {
  it('is removed after 24 h with no live thread and no open PR, and the row log names the removal', async () => {
    const h = harness([issue(2, { labels: ['agent-in-progress'], updatedAt: ago(25) })], [idleRow(2)])
    await h.sync.reconcile()
    expect(h.deletes()).toEqual([`repos/${REPO}/issues/2/labels/agent-in-progress`])
    expect(h.logged).toEqual([{ subject: `${REPO}#2`, op: 'remove-label', reason: 'agent-in-progress: no live thread and no open PR for 24 h' }])
  })

  it('stays inside the 24 h window', async () => {
    const h = harness([issue(2, { labels: ['agent-in-progress'], updatedAt: ago(23) })], [idleRow(2)])
    await h.sync.reconcile()
    expect(h.deletes()).toEqual([])
  })

  it('stays while a thread is live', async () => {
    const h = harness([issue(2, { labels: ['agent-in-progress'], updatedAt: ago(30) })], [busyRow(2)])
    await h.sync.reconcile()
    expect(h.deletes()).toEqual([])
  })

  it('stays while a PR is open', async () => {
    const pr = { number: 9, state: 'OPEN' as const, baseRefName: 'develop', body: 'Closes #2' }
    const h = harness([issue(2, { labels: ['agent-in-progress'], updatedAt: ago(30), prs: [pr] })], [idleRow(2)])
    await h.sync.reconcile()
    expect(h.deletes()).toEqual([])
  })

  it('stays when T3 cannot be read, since a thread may be live', async () => {
    const unknown = { key: `story:${REPO}#2`, state: { kind: 'idle', t3: 'unknown', facts: { kind: 'ready' } } } as unknown as Row
    const h = harness([issue(2, { labels: ['agent-in-progress'], updatedAt: ago(30) })], [unknown])
    await h.sync.reconcile()
    expect(h.deletes()).toEqual([])
  })
})
