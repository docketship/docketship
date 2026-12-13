import { describe, expect, it } from 'vitest'
import type { Graph, GraphIssue } from '../../../src/producer/issue-graph/schema.js'
import { createPageDetails, createPageDetailsCache } from '../../../packages/hub/src/rows/page-row-details.js'

const issue = (number: number, over: Partial<GraphIssue> = {}): GraphIssue => ({
  number, title: `Issue ${number}`, state: 'OPEN', stateReason: null, body: '', url: `https://github.com/o/r/issues/${number}`, updatedAt: '2026-10-08T00:00:00Z',
  labels: [], parent: null, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [], ...over,
})

const graph = (issues: GraphIssue[]): Graph => ({ repo: 'o/r', defaultBranch: 'develop', issues })

describe('createPageDetails', () => {
  it('reads label colors across the repo, issue bodies, and the ladder id from the held graph', () => {
    const g = graph([
      issue(1, { labels: ['epic'], labelColors: { epic: '5319e7' }, body: 'The epic.' }),
      issue(5, { labels: ['bug'], labelColors: { bug: 'd73a4a' }, body: 'A story body.', parent: { number: 1, state: 'OPEN', labels: ['epic'] } }),
    ])
    const details = createPageDetails({ graphs: () => [{ repo: 'o/r', graph: g }], known: () => new Map([[1, 'E1']]) })
    expect(details.labelColors('o/r')).toEqual({ epic: '5319e7', bug: 'd73a4a' })
    expect(details.labelColors('O/R')).toEqual({ epic: '5319e7', bug: 'd73a4a' })
    expect(details.labelColors('x/y')).toEqual({})
    expect(details.body('o/r', 5)).toBe('A story body.')
    expect(details.body('o/r', 99)).toBeNull()
    expect(details.ladderId('o/r', 5)).toBe('E1-5')
    expect(details.ladderId('o/r', 1)).toBe('E1')
  })

  it('reads the epic short code of a story and of its epic, derived from the title when the epic stores none', () => {
    const g = graph([
      issue(1132, { labels: ['epic'], title: 'EPIC: a reusable GitHub mirror component, fed by webhooks' }),
      issue(1298, { parent: { number: 1132, state: 'OPEN', labels: ['epic'] } }),
      issue(7, { labels: ['epic'], title: 'EPIC: a picker that starts threads', body: '```yaml\nid: START\n```\nBody.' }),
      issue(8, { parent: { number: 7, state: 'OPEN', labels: ['epic'] } }),
      issue(9),
    ])
    const details = createPageDetails({ graphs: () => [{ repo: 'o/r', graph: g }], known: () => undefined })
    expect(details.epicCode('o/r', 1298)).toBe('MIRROR')
    expect(details.epicCode('o/r', 1132)).toBe('MIRROR')
    expect(details.epicCode('o/r', 8)).toBe('START')
    expect(details.epicCode('o/r', 7)).toBe('START')
    expect(details.epicCode('o/r', 9)).toBeNull()
    expect(details.epicCode('x/y', 1)).toBeNull()
  })

  it("reads the last image in a merged PR's body as the review screenshot of an issue left open", () => {
    const prBody = '![a](https://example.test/a.png)\n\nafter:\n\n![b](https://example.test/b.png)'
    const g = graph([issue(5, { body: 'Done when:\n- `James:` looks right', prs: [{ number: 9, state: 'MERGED', baseRefName: 'develop', body: prBody, mergedAt: '2026-10-09T00:00:00Z' }] })])
    const details = createPageDetails({ graphs: () => [{ repo: 'o/r', graph: g }], known: () => undefined })
    expect(details.reviewScreenshotUrl('o/r', 5)).toBe('https://example.test/b.png')
    expect(details.reviewScreenshotUrl('o/r', 6)).toBeNull()
  })

  it('classifies a held graph once, however many rows ask', () => {
    let reads = 0
    const g = graph([issue(5)])
    const details = createPageDetails({ graphs: () => [{ repo: 'o/r', graph: g }], known: () => { reads += 1; return undefined } })
    details.ladderId('o/r', 5)
    details.ladderId('o/r', 5)
    details.ladderId('o/r', 6)
    expect(reads).toBe(1)
  })

  // docketship#2873: the hub builds page details once per rows compute, about once a second. A cache kept per compute classified every repo's graph on every compute
  // (218 ms of a 15 s hub profile). A cache shared across computes keeps a graph's index while the graph object and its epic prefixes are the same.
  describe('a cache shared across computes', () => {
    /** `g` behind a proxy that counts reads of its issue list: building an index reads it, a cached index does not. */
    const counted = (g: Graph): { graph: Graph; reads: () => number } => {
      let reads = 0
      const graph = new Proxy(g, { get: (target, prop, receiver) => { if (prop === 'issues') reads += 1; return Reflect.get(target, prop, receiver) as unknown } })
      return { graph, reads: () => reads }
    }

    it('classifies a graph once over two computes with the same graph object and the same prefixes', () => {
      const cache = createPageDetailsCache()
      const g = counted(graph([issue(1, { labels: ['epic'] }), issue(5, { parent: { number: 1, state: 'OPEN', labels: ['epic'] } })]))
      const prefixes = new Map([[1, 'E1']])
      const first = createPageDetails({ graphs: () => [{ repo: 'o/r', graph: g.graph }], known: () => prefixes }, cache)
      expect(first.ladderId('o/r', 5)).toBe('E1-5')
      const afterFirst = g.reads()
      expect(afterFirst).toBeGreaterThan(0)
      const second = createPageDetails({ graphs: () => [{ repo: 'o/r', graph: g.graph }], known: () => prefixes }, cache)
      expect(second.ladderId('o/r', 5)).toBe('E1-5')
      expect(second.body('o/r', 5)).toBe('')
      expect(g.reads()).toBe(afterFirst)
    })

    it('classifies again for a new graph object or new prefixes', () => {
      const cache = createPageDetailsCache()
      const g = graph([issue(1, { labels: ['epic'] }), issue(5, { parent: { number: 1, state: 'OPEN', labels: ['epic'] } })])
      expect(createPageDetails({ graphs: () => [{ repo: 'o/r', graph: g }], known: () => new Map([[1, 'E1']]) }, cache).ladderId('o/r', 5)).toBe('E1-5')
      expect(createPageDetails({ graphs: () => [{ repo: 'o/r', graph: g }], known: () => new Map([[1, 'E2']]) }, cache).ladderId('o/r', 5)).toBe('E2-5')
      const edited = graph([issue(1, { labels: ['epic'] }), issue(5, { body: 'Edited.', parent: { number: 1, state: 'OPEN', labels: ['epic'] } })])
      expect(createPageDetails({ graphs: () => [{ repo: 'o/r', graph: edited }], known: () => new Map([[1, 'E2']]) }, cache).body('o/r', 5)).toBe('Edited.')
    })
  })

  // docketship#105: an issue write makes a new graph; a row reads `repoColors` by identity, so the colors of a repo whose colors held must be the same object.
  it('returns the same label colors object for a new graph whose colors did not change, and a new one when they did', () => {
    const cache = createPageDetailsCache()
    const colorsOf = (g: Graph): Record<string, string> => createPageDetails({ graphs: () => [{ repo: 'o/r', graph: g }], known: () => undefined }, cache).labelColors('o/r')
    const first = colorsOf(graph([issue(1, { labelColors: { bug: 'd73a4a' } }), issue(2, { title: 'before' })]))
    const edited = colorsOf(graph([issue(1, { labelColors: { bug: 'd73a4a' } }), issue(2, { title: 'after' })]))
    expect(edited).toBe(first)
    const recolored = colorsOf(graph([issue(1, { labelColors: { bug: 'ffffff' } }), issue(2)]))
    expect(recolored).not.toBe(first)
    expect(recolored).toEqual({ bug: 'ffffff' })
  })
})
