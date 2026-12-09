// Story #4274: `docketship story edges <owner/repo>` against a fixture repo, through the command table and the GitHub port.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { COMMANDS } from '../../src/cli/commands.js'
import { ports, type Ports } from '../../src/ports/index.js'
import { installPorts } from '../helpers/install-ports.js'
import { fakeGitHub } from '../helpers/fakes/github.js'

interface FixturePr { number: number; state: 'OPEN' | 'MERGED' | 'CLOSED'; headRefName?: string; body?: string; repo?: string }
interface FixtureIssue {
  number: number
  body?: string
  blockedBy?: { number: number; state?: 'OPEN' | 'CLOSED'; repo?: string }[]
  /** PRs that cross-reference the issue. */
  prs?: FixturePr[]
  /** Further pages of cross-references, read one per `timelineItems(after:)` request. */
  laterPrs?: FixturePr[][]
}

const sourceNode = (p: FixturePr) => ({ source: { number: p.number, state: p.state, headRefName: p.headRefName ?? 'feature/x', body: p.body ?? '', repository: { nameWithOwner: p.repo ?? 'o/r' } } })

const issueNode = (i: FixtureIssue) => ({
  number: i.number,
  body: i.body ?? '',
  blockedBy: {
    totalCount: i.blockedBy?.length ?? 0,
    nodes: (i.blockedBy ?? []).map((b) => ({ number: b.number, state: b.state ?? 'OPEN', repository: { nameWithOwner: b.repo ?? 'o/r' } })),
  },
  timelineItems: {
    pageInfo: { hasNextPage: (i.laterPrs?.length ?? 0) > 0, endCursor: '0' },
    // An issue that cross-references another matches no PullRequest fragment, so GitHub answers an empty source.
    nodes: [{ source: {} }, ...(i.prs ?? []).map(sourceNode)],
  },
})

let previous: Ports | undefined
afterEach(() => {
  if (previous !== undefined) installPorts(previous)
  previous = undefined
  vi.restoreAllMocks()
})

/** Runs `docketship <argv>` with `gh` answering from `pages` of open issues and from `files` by PR number. */
async function docketship(argv: string[], pages: FixtureIssue[][], files: Record<number, string[]> = {}) {
  const github = fakeGitHub({
    run: (args) => {
      if (args[0] === 'api' && args[1] === 'graphql' && args.some((a) => a.startsWith('number='))) {
        // The timeline query for one issue: `after` names the page already read.
        const number = Number(args.find((a) => a.startsWith('number='))!.slice('number='.length))
        const after = Number(args.find((a) => a.startsWith('after='))!.slice('after='.length))
        const later = pages.flat().find((i) => i.number === number)?.laterPrs ?? []
        return JSON.stringify({ data: { repository: { issue: { timelineItems: { pageInfo: { hasNextPage: after + 1 < later.length, endCursor: String(after + 1) }, nodes: (later[after] ?? []).map(sourceNode) } } } } })
      }
      if (args[0] === 'api' && args[1] === 'graphql') {
        const cursor = args.find((a) => a.startsWith('endCursor='))
        const page = cursor === undefined ? 0 : Number(cursor.slice('endCursor='.length))
        return JSON.stringify({ data: { repository: { issues: { nodes: (pages[page] ?? []).map(issueNode), pageInfo: { hasNextPage: page + 1 < pages.length, endCursor: String(page + 1) } } } } })
      }
      const pr = /^repos\/o\/r\/pulls\/(\d+)\/files/.exec(args[1] ?? '')
      if (args[0] === 'api' && pr !== null) return (files[Number(pr[1])] ?? []).map((f) => `${f}\n`).join('')
      throw new Error(`unexpected gh call: ${args.join(' ')}`)
    },
  })
  previous = installPorts({ ...ports(), github })
  let out = ''
  let err = ''
  vi.spyOn(process.stdout, 'write').mockImplementation((t) => ((out += String(t)), true))
  vi.spyOn(process.stderr, 'write').mockImplementation((t) => ((err += String(t)), true))
  const story = COMMANDS.find((c) => c.name === 'story')!
  const code = await story.run(argv.slice(1), { entryUrl: import.meta.url })
  vi.restoreAllMocks()
  return { code, out, err, lines: out.trimEnd().split('\n'), runs: github.runs }
}

const EDGES = ['story', 'edges', 'o/r']

describe('docketship story edges', () => {
  it('lists each open blocked_by link, marks the ones with no shared path, and closes with the count', async () => {
    const result = await docketship(EDGES, [[
      { number: 1, body: 'Edits `src/a.ts:12`.' },
      { number: 2, body: 'Edits `src/a.ts`.', blockedBy: [{ number: 1 }] },
      { number: 3, body: 'Edits `src/c.ts`.', blockedBy: [{ number: 1 }, { number: 9, state: 'CLOSED' }] },
    ]])
    expect(result.code).toBe(0)
    expect(result.lines).toEqual([
      '#2 blocked by #1: shares src/a.ts (both cite it)',
      '#3 blocked by #1: no shared path',
      '2 links, 1 share no path',
    ])
  })

  it('counts a cited directory as shared with a cited file under it', async () => {
    const result = await docketship(EDGES, [[
      { number: 1, body: 'Edits `src/core/`.' },
      { number: 2, body: 'Edits `src/core/x.ts`.', blockedBy: [{ number: 1 }] },
    ]])
    expect(result.lines[0]).toBe('#2 blocked by #1: shares src/core/x.ts (both cite it)')
  })

  it('reads a blocker on a later page of open issues', async () => {
    const result = await docketship(EDGES, [
      [{ number: 2, body: '`src/a.ts`', blockedBy: [{ number: 1 }] }],
      [{ number: 1, body: '`src/a.ts`' }],
    ])
    expect(result.lines).toEqual(['#2 blocked by #1: shares src/a.ts (both cite it)', '1 links, 0 share no path'])
  })

  it('marks a link shared when the open or merged PRs of both stories change a common file, own by branch or Closes', async () => {
    const result = await docketship(EDGES, [[
      { number: 1, prs: [{ number: 50, state: 'MERGED', headRefName: 'story/E9-1-slug' }] },
      { number: 2, blockedBy: [{ number: 1 }], prs: [{ number: 51, state: 'OPEN', body: 'Closes #2' }] },
    ]], { 50: ['src/shared.ts', 'src/one.ts'], 51: ['src/two.ts', 'src/shared.ts'] })
    expect(result.lines).toEqual(['#2 blocked by #1: shares src/shared.ts (PR #50 and PR #51 change it)', '1 links, 0 share no path'])
  })

  it("marks a link shared when the blocker's PR changes a path the blocked story cites, naming the PR and the path", async () => {
    const result = await docketship(EDGES, [[
      { number: 1, body: 'Edits `src/one.ts`.', prs: [{ number: 50, state: 'MERGED', headRefName: 'story/1-slug' }] },
      { number: 2, body: 'Edits `src/core/attempt.ts:40`.', blockedBy: [{ number: 1 }] },
    ]], { 50: ['src/one.ts', 'src/core/attempt.ts'] })
    expect(result.lines).toEqual(["#2 blocked by #1: shares src/core/attempt.ts (PR #50 of #1 changes it; #2 cites it)", '1 links, 0 share no path'])
  })

  it("marks a link shared when the blocked story's PR changes a path the blocker cites", async () => {
    const result = await docketship(EDGES, [[
      { number: 1, body: 'Edits `src/page/`.' },
      { number: 2, body: 'No paths.', blockedBy: [{ number: 1 }], prs: [{ number: 51, state: 'OPEN', body: 'Closes #2' }] },
    ]], { 51: ['src/page/needs.tsx'] })
    expect(result.lines).toEqual(['#2 blocked by #1: shares src/page/needs.tsx (PR #51 of #2 changes it; #1 cites it)', '1 links, 0 share no path'])
  })

  it("leaves a link unshared when the blocker's PR changes a path the blocked story does not cite", async () => {
    const result = await docketship(EDGES, [[
      { number: 1, prs: [{ number: 50, state: 'MERGED', headRefName: 'story/1-slug' }] },
      { number: 2, body: 'Edits `src/other.ts`.', blockedBy: [{ number: 1 }] },
    ]], { 50: ['src/one.ts'] })
    expect(result.lines).toEqual(['#2 blocked by #1: no shared path', '1 links, 1 share no path'])
  })

  it('leaves out a PR that only mentions the story, a closed unmerged PR, and a PR of another repo', async () => {
    const result = await docketship(EDGES, [[
      { number: 1, prs: [{ number: 50, state: 'OPEN', headRefName: 'story/1-slug' }] },
      {
        number: 2,
        blockedBy: [{ number: 1 }],
        prs: [
          { number: 60, state: 'OPEN', headRefName: 'story/70-split-2-files', body: 'Refs #2' },
          { number: 61, state: 'CLOSED', headRefName: 'story/2-slug' },
          { number: 62, state: 'OPEN', headRefName: 'story/2-slug', repo: 'o/other' },
        ],
      },
    ]], { 50: ['src/shared.ts'], 60: ['src/shared.ts'], 61: ['src/shared.ts'], 62: ['src/shared.ts'] })
    expect(result.lines).toEqual(['#2 blocked by #1: no shared path', '1 links, 1 share no path'])
  })

  it('marks a link to another repo as sharing no path, naming that repo', async () => {
    const result = await docketship(EDGES, [[{ number: 2, body: '`src/a.ts`', blockedBy: [{ number: 5, repo: 'o/other' }] }]])
    expect(result.lines).toEqual(['#2 blocked by o/other#5: no shared path (blocker in another repo)', '1 links, 1 share no path'])
  })

  it('marks a link shared when the PR that changes the shared file is on the second page of cross-references', async () => {
    const result = await docketship(EDGES, [[
      { number: 1, prs: [{ number: 50, state: 'OPEN', headRefName: 'story/1-slug' }] },
      { number: 2, blockedBy: [{ number: 1 }], laterPrs: [[{ number: 51, state: 'OPEN', headRefName: 'story/2-slug' }]] },
    ]], { 50: ['src/shared.ts'], 51: ['src/shared.ts'] })
    expect(result.lines).toEqual(['#2 blocked by #1: shares src/shared.ts (PR #50 and PR #51 change it)', '1 links, 0 share no path'])
    expect(result.err).toBe('')
  })

  it('reads every later page of a story whose cross-references fill three pages', async () => {
    const result = await docketship(EDGES, [[
      { number: 1, laterPrs: [[{ number: 50, state: 'OPEN', headRefName: 'story/9-other' }], [{ number: 52, state: 'MERGED', headRefName: 'story/1-slug' }]] },
      { number: 2, blockedBy: [{ number: 1 }], prs: [{ number: 51, state: 'OPEN', headRefName: 'story/2-slug' }] },
    ]], { 51: ['src/shared.ts'], 52: ['src/shared.ts'] })
    expect(result.lines[0]).toBe('#2 blocked by #1: shares src/shared.ts (PR #52 and PR #51 change it)')
  })

  it('reads a story\'s later pages once however many links name it', async () => {
    const result = await docketship(EDGES, [[
      { number: 1, laterPrs: [[{ number: 50, state: 'OPEN', headRefName: 'story/1-slug' }]] },
      { number: 2, blockedBy: [{ number: 1 }], prs: [{ number: 51, state: 'OPEN', headRefName: 'story/2-slug' }] },
      { number: 3, blockedBy: [{ number: 1 }], prs: [{ number: 52, state: 'OPEN', headRefName: 'story/3-slug' }] },
    ]], { 50: ['src/a.ts'], 51: ['src/b.ts'], 52: ['src/c.ts'] })
    expect(result.lines.at(-1)).toBe('2 links, 2 share no path')
    expect(result.runs.filter((r) => r.includes('number=1'))).toHaveLength(1)
  })

  it('reads no later page of a story that no link names', async () => {
    const result = await docketship(EDGES, [[{ number: 1, laterPrs: [[]] }, { number: 3, laterPrs: [[]] }, { number: 2, blockedBy: [{ number: 1 }] }]])
    expect(result.runs.filter((r) => r.includes('number=3'))).toHaveLength(0)
  })

  it('prints only the closing line for a repo with no open link', async () => {
    const result = await docketship(EDGES, [[{ number: 1 }]])
    expect(result.lines).toEqual(['0 links, 0 share no path'])
  })

  it('exits 2 with usage for a missing repo', async () => {
    const result = await docketship(['story', 'edges'], [[]])
    expect(result.code).toBe(2)
    expect(result.err).toBe('usage: docketship story edges <owner/repo>\n')
    expect(result.runs).toEqual([])
  })
})
