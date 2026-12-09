// docketship#1494 at the epic-id-sync boundary: the sync reads the held graphs, re-reads each candidate epic through `gh api`, and PATCHes the epic
// body with the `id:` line the picker derived from its title (#1481), only in a repo the registry lets the picker write to.
import { describe, expect, it } from 'vitest'
import { createEpicIdSync } from '../../src/github-writes/epic-id-sync.js'
import { fakeGitHub } from '../helpers/fakes/github.js'
import { epicCodes } from '../../src/producer/issue-graph/ladder-id.js'
import { parseFrontmatter } from '../../src/producer/picker/frontmatter.js'
import type { Graph, GraphIssue } from '../../src/producer/issue-graph/schema.js'

const REPO = 'acme/widgets'

const issue = (number: number, over: Partial<GraphIssue>): GraphIssue => ({
  number, title: `Issue ${number}`, state: 'OPEN', stateReason: null, body: '', url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: '2026-11-02T12:00:00Z', labels: [], parent: null, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [], ...over,
})
const epic = (number: number, title: string, body = '## Done when\n\n- `test:` it works\n'): GraphIssue => issue(number, { title, body, labels: ['epic'] })

/** GitHub as a store: a PATCH replaces the issue's body, and the graph the sync reads next shows it. */
function harness(issues: GraphIssue[], writable = true) {
  const calls: string[][] = []
  const gh = fakeGitHub({ run: async (args) => {
    calls.push([...args])
    const number = Number(/issues\/(\d+)/.exec(args.join(' '))?.[1])
    const found = issues.find((i) => i.number === number)
    if (found === undefined) throw new Error('no such issue')
    if (args.includes('PATCH')) {
      found.body = (args.find((a) => a.startsWith('body=')) ?? '').slice('body='.length)
      found.updatedAt = new Date(Date.parse(found.updatedAt) + 1000).toISOString()
      return ''
    }
    return JSON.stringify({ body: found.body, state: found.state.toLowerCase(), labels: found.labels, updated_at: found.updatedAt })
  } })
  const graph = (): Graph => ({ repo: REPO, defaultBranch: 'main', issues: issues.map((i) => ({ ...i })) })
  const warnings: string[] = []
  const sync = createEpicIdSync({ graphs: () => [graph()], writable: (repo) => writable && repo === REPO, gh, warn: (m) => warnings.push(m) })
  const patches = (): string[][] => calls.filter((c) => c.includes('PATCH'))
  return { sync, patches, graph, warnings }
}

describe('an epic with no id: line', () => {
  it('gets the derived id: line in its body on the first read, and a second read patches nothing', async () => {
    const h = harness([epic(1132, 'EPIC: a reusable GitHub mirror component')])
    await h.sync.reconcile()
    expect(h.patches()).toHaveLength(1)
    expect(h.patches()[0]?.slice(0, 4)).toEqual(['api', `repos/${REPO}/issues/1132`, '-X', 'PATCH'])
    const body = (h.patches()[0] ?? []).find((a) => a.startsWith('body='))?.slice('body='.length) ?? ''
    expect(parseFrontmatter(body.trimStart()).id).toBe('MIRROR')
    expect(body).toContain('## Done when\n\n- `test:` it works\n')
    await h.sync.reconcile()
    expect(h.patches()).toHaveLength(1)
  })

  it('puts the line inside a yaml block the body already opens with, keeping its other keys', async () => {
    const h = harness([epic(7, 'EPIC: faster rows', '```yaml\nrung: epic\ntitle: t\n```\n\n# Epic\n')])
    await h.sync.reconcile()
    const body = (h.patches()[0] ?? []).find((a) => a.startsWith('body='))?.slice('body='.length) ?? ''
    expect(parseFrontmatter(body)).toEqual({ rung: 'epic', title: 't', id: 'FASTER' })
    expect(body.endsWith('\n\n# Epic\n')).toBe(true)
  })

  it('stores the next title word for an epic whose first word another epic already holds', async () => {
    const h = harness([epic(1, 'EPIC: mirror one'), epic(2, 'EPIC: mirror two')])
    await h.sync.reconcile()
    const stored = h.patches().map((c) => parseFrontmatter((c.find((a) => a.startsWith('body=')) ?? '').slice('body='.length)).id)
    expect(stored).toEqual(['MIRROR', 'TWO'])
  })

  it('is left alone when the live body gained an id: line after the graph was read', async () => {
    const issues = [epic(1132, 'EPIC: a reusable GitHub mirror component')]
    const h = harness(issues)
    const stale = h.graph()
    issues[0]!.body = '```yaml\nid: HAND\n```\n'
    const sync = createEpicIdSync({ graphs: () => [stale], writable: () => true, gh: fakeGitHub({ run: async (args) => {
      if (args.includes('PATCH')) throw new Error('must not patch')
      return JSON.stringify({ body: issues[0]!.body, state: 'open', labels: ['epic'], updated_at: '2026-11-02T12:00:05Z' })
    } }), warn: () => undefined })
    await sync.reconcile()
    expect(h.patches()).toEqual([])
  })

  it('is left alone when its title offers no code, since E<number> needs no storing', async () => {
    const h = harness([epic(9, 'EPIC: a the of')])
    await h.sync.reconcile()
    expect(h.patches()).toEqual([])
  })

  it('is left alone when it is closed', async () => {
    const closed = { ...epic(3, 'EPIC: old mirror work'), state: 'CLOSED' as const }
    const h = harness([closed])
    await h.sync.reconcile()
    expect(h.patches()).toEqual([])
  })

  it('warns and goes on to the next epic when a PATCH fails', async () => {
    const issues = [epic(1, 'EPIC: alpha thing'), epic(2, 'EPIC: beta thing')]
    const h = harness(issues)
    const patched: string[] = []
    const sync = createEpicIdSync({ graphs: () => [h.graph()], writable: () => true, warn: (m) => h.warnings.push(m), gh: fakeGitHub({ run: async (args) => {
      if (args.includes('PATCH') && args.includes('repos/acme/widgets/issues/1')) throw new Error('403')
      if (args.includes('PATCH')) {
        patched.push(args[1] ?? '')
        return ''
      }
      const n = Number(/issues\/(\d+)/.exec(args.join(' '))?.[1])
      return JSON.stringify({ body: issues.find((i) => i.number === n)?.body ?? '', state: 'open', labels: ['epic'], updated_at: 'x' })
    } }) })
    await sync.reconcile()
    expect(h.warnings).toEqual([`epic id not stored on ${REPO}#1: 403`])
    expect(patched).toEqual([`repos/${REPO}/issues/2`])
  })
})

describe('an epic in a repo the picker only reads', () => {
  it('keeps its derived code and receives no PATCH', async () => {
    const h = harness([epic(1132, 'EPIC: a reusable GitHub mirror component')], false)
    await h.sync.reconcile()
    expect(h.patches()).toEqual([])
    expect(epicCodes(h.graph()).get(1132)).toBe('MIRROR')
  })
})

describe('an epic whose body already holds an id: line', () => {
  it('keeps that code after its title changes, and receives no PATCH', async () => {
    const h = harness([epic(1132, 'EPIC: a reusable GitHub mirror component')])
    await h.sync.reconcile()
    expect(epicCodes(h.graph()).get(1132)).toBe('MIRROR')
    const issues = h.graph().issues
    const renamed: Graph = { repo: REPO, defaultBranch: 'main', issues: issues.map((i) => ({ ...i, title: 'EPIC: the page shows rows' })) }
    expect(epicCodes(renamed).get(1132)).toBe('MIRROR')
    const calls: string[][] = []
    const sync = createEpicIdSync({ graphs: () => [renamed], writable: () => true, warn: () => undefined, gh: fakeGitHub({ run: async (args) => { calls.push([...args]); return '' } }) })
    await sync.reconcile()
    expect(calls).toEqual([])
  })
})
