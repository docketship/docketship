import { describe, expect, it } from 'vitest'
import { runStoryRelated } from '../../src/cli/commands/story-related-cli.js'
import { fakeGitHub } from '../helpers/fakes/github.js'

const NOW = new Date('2026-10-30T12:00:00Z')
const BODY = 'Touches `src/cli.ts` and `packages/hub/src/github-read/github-source.ts:43`.\n\n## Done when\n- test: x\n'

interface Fixture {
  body?: string
  /** `gh api .../issues/N/parent`: a parent issue number, or null for a 404. */
  parent?: number | null
  subIssues?: { number: number; title: string; state: string }[]
  /** `gh issue list --search "<path> in:body"` results, by path. */
  byPath?: Record<string, { number: number; title: string; state: string; closedAt: string | null }[]>
  prs?: { number: number; title: string; files: { path: string }[]; headRefName?: string; body?: string }[]
  /** Paths whose `gh issue list` search fails, as a rate limit would. */
  failPaths?: string[]
}

async function run(argv: string[], fx: Fixture) {
  const out: string[] = []
  const err: string[] = []
  const calls: string[][] = []
  const runGh = (args: readonly string[]): string => {
    calls.push([...args])
    const joined = args.join(' ')
    if (args[0] === 'api' && /issues\/7\/parent$/.test(joined)) {
      if (fx.parent == null) throw Object.assign(new Error('gh failed'), { stderr: 'gh: Not Found (HTTP 404)' })
      return JSON.stringify({ number: fx.parent })
    }
    if (args[0] === 'api' && /issues\/\d+\/sub_issues/.test(joined)) return JSON.stringify(fx.subIssues ?? [])
    if (args[0] === 'api' && /issues\/7$/.test(joined)) return JSON.stringify({ number: 7, body: fx.body ?? BODY })
    if (args[0] === 'issue' && args[1] === 'list') {
      const search = args[args.indexOf('--search') + 1] ?? ''
      const path = search.replace(/ in:body$/, '')
      if (fx.failPaths?.includes(path)) throw Object.assign(new Error('gh failed'), { stderr: 'API rate limit exceeded' })
      return JSON.stringify(fx.byPath?.[path] ?? [])
    }
    if (args[0] === 'pr' && args[1] === 'list') return JSON.stringify((fx.prs ?? []).map((pr) => ({ headRefName: 'feature/x', body: '', ...pr })))
    throw new Error(`unexpected gh call: ${joined}`)
  }
  const code = await runStoryRelated(argv, { gh: fakeGitHub({ run: runGh }), now: NOW, out: (t) => out.push(t), err: (t) => err.push(t) })
  return { code, out: out.join(''), err: err.join(''), calls }
}

describe('docketship story related', () => {
  it('prints epic siblings, open and recent path stories, and open PRs touching a cited path, one per line with the reason', async () => {
    const result = await run(['o/r', '7'], {
      parent: 1,
      subIssues: [{ number: 7, title: 'Self', state: 'open' }, { number: 8, title: 'Sibling', state: 'open' }],
      byPath: {
        'src/cli.ts': [
          { number: 7, title: 'Self', state: 'OPEN', closedAt: null },
          { number: 9, title: 'Open path story', state: 'OPEN', closedAt: null },
          { number: 10, title: 'Recently closed', state: 'CLOSED', closedAt: '2026-10-20T00:00:00Z' },
          { number: 11, title: 'Closed long ago', state: 'CLOSED', closedAt: '2026-06-01T00:00:00Z' },
        ],
      },
      prs: [
        { number: 50, title: 'Touches the lint file', files: [{ path: 'packages/hub/src/github-read/github-source.ts' }, { path: 'README.md' }] },
        { number: 51, title: 'Unrelated', files: [{ path: 'docs/a.md' }] },
      ],
    })
    expect(result.code).toBe(0)
    const lines = result.out.trimEnd().split('\n')
    expect(lines).toEqual([
      '#9 open "Open path story": cites src/cli.ts',
      '#8 open "Sibling": same epic #1',
      '#10 closed 2026-10-20 "Recently closed": cites src/cli.ts',
      'PR #50 "Touches the lint file": changes packages/hub/src/github-read/github-source.ts',
    ])
  })

  it('merges two reasons for one issue into one line', async () => {
    const result = await run(['o/r', '7'], {
      parent: 1,
      subIssues: [{ number: 8, title: 'Both', state: 'open' }],
      byPath: { 'src/cli.ts': [{ number: 8, title: 'Both', state: 'OPEN', closedAt: null }] },
    })
    expect(result.out.trimEnd().split('\n')).toEqual(['#8 open "Both": same epic #1; cites src/cli.ts'])
  })

  it('prints one line naming the search and exits 0 for an issue with no cited path and no epic', async () => {
    const result = await run(['o/r', '7'], { body: 'No paths here.\n', parent: null })
    expect(result.code).toBe(0)
    const lines = result.out.trimEnd().split('\n')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^no candidates found/)
    expect(lines[0]).toContain('parent epic')
    expect(lines[0]).toContain('no cited repo paths')
  })

  it('ranks issues by shared reasons, then open before closed, then newest, and prints at most 20 with a count of the rest', async () => {
    const many = Array.from({ length: 24 }, (_, i) => ({ number: 100 + i, title: `S${i}`, state: 'OPEN', closedAt: null }))
    const result = await run(['o/r', '7'], {
      parent: 1,
      subIssues: [{ number: 8, title: 'Both', state: 'open' }],
      byPath: {
        'src/cli.ts': [
          { number: 8, title: 'Both', state: 'OPEN', closedAt: null },
          { number: 9, title: 'Recent closed', state: 'CLOSED', closedAt: '2026-10-25T00:00:00Z' },
          ...many,
        ],
      },
    })
    const lines = result.out.trimEnd().split('\n')
    expect(lines[0]).toBe('#8 open "Both": same epic #1; cites src/cli.ts')
    expect(lines[1]).toBe('#123 open "S23": cites src/cli.ts')
    expect(lines).toHaveLength(21)
    expect(lines[20]).toBe('... 6 more candidates with fewer shared reasons, closed, or older')
    expect(result.out).not.toContain('#9 closed')
  })

  it('leaves the story\'s own PR out: a story/<prefix>-7-<slug> branch or a body that closes #7', async () => {
    const result = await run(['o/r', '7'], {
      parent: null,
      prs: [
        { number: 60, title: 'Own branch', headRefName: 'story/7-slug', files: [{ path: 'src/cli.ts' }] },
        { number: 61, title: 'Own epic branch', headRefName: 'story/E1-7-slug', files: [{ path: 'src/cli.ts' }] },
        { number: 62, title: 'Closes it', body: 'Fixes it.\n\nCloses #7', files: [{ path: 'src/cli.ts' }] },
        { number: 63, title: 'Other story', headRefName: 'story/E1-70-slug', body: 'Closes #70', files: [{ path: 'src/cli.ts' }] },
      ],
    })
    expect(result.out.trimEnd().split('\n')).toEqual(['PR #63 "Other story": changes src/cli.ts'])
  })

  it('keeps another story\'s PR whose slug holds the number 7', async () => {
    const result = await run(['o/r', '7'], {
      parent: null,
      prs: [{ number: 64, title: 'Other slug', headRefName: 'story/70-split-7-files', files: [{ path: 'src/cli.ts' }] }],
    })
    expect(result.out.trimEnd().split('\n')).toEqual(['PR #64 "Other slug": changes src/cli.ts'])
  })

  it('prints a line naming a path whose search failed and still lists the rest', async () => {
    const result = await run(['o/r', '7'], {
      parent: null,
      failPaths: ['src/cli.ts'],
      byPath: { 'packages/hub/src/github-read/github-source.ts': [{ number: 9, title: 'Lint story', state: 'OPEN', closedAt: null }] },
    })
    expect(result.code).toBe(0)
    expect(result.out.trimEnd().split('\n')).toEqual(['#9 open "Lint story": cites packages/hub/src/github-read/github-source.ts', 'search failed for src/cli.ts'])
  })

  it('exits 2 with usage for a bad argument list', async () => {
    const result = await run(['o/r'], {})
    expect(result.code).toBe(2)
    expect(result.err).toContain('usage: ')
  })
})
