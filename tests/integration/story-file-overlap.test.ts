// #166: `story file` and `done-check --lint` require one `## Overlap` line for each candidate the `story related` lookup returns:
// `supersedes #N`, `extends #N`, or `distinct from #N: <reason>`. A `supersedes` line closes #N as not planned once the new story exists.
import { describe, expect, it } from 'vitest'
import { runStoryFile } from '../../src/cli/commands/story-file-cli.js'
import { lintMain } from '../../src/done-check/done-check-lint.js'
import { FakeFilingGh } from '../helpers/fake-filing-gh.js'

const NOW = new Date('2026-12-13T12:00:00Z')
const REPO = 'o/r'
const BODY = 'Touches `src/cli.ts`.\n\n## Done when\n\n- test: x\n\n## Won\'t\n\n- y\n'
const withOverlap = (...lines: string[]) => `${BODY}\n## Overlap\n\n${lines.map((l) => `- ${l}`).join('\n')}\n`
const ARGS = [REPO, '--parent', '1', '--title', 'feat: a story', '--body-file', 'body.md']

/** A repo whose epic #1 already holds sibling #5 "Sibling story" and a path hit #6 "Cites the file". */
function seed(gh: FakeFilingGh, { path = true }: { path?: boolean } = {}): void {
  gh.issues.push({ number: 5, title: 'Sibling story', body: '', labels: [], state: 'open', parent: 1, comments: [] })
  if (path) gh.pathHits = [{ number: 6, title: 'Cites the file', state: 'OPEN', closedAt: null }]
}

async function file(body: string, setup: (gh: FakeFilingGh) => void = seed) {
  const gh = new FakeFilingGh(REPO, 9)
  gh.seedEpic('EPIC: Sample', 1)
  setup(gh)
  const out: string[] = []
  const err: string[] = []
  const code = await runStoryFile(ARGS, { gh: gh.port, now: NOW, readFile: () => body, out: (t) => out.push(t), err: (t) => err.push(t) })
  return { gh, code, out: out.join(''), err: err.join('') }
}

describe('docketship story file: ## Overlap', () => {
  it('exits non-zero, creates nothing, and prints each candidate number and title when the body has no ## Overlap line', async () => {
    const r = await file(BODY)
    expect(r.code).not.toBe(0)
    expect(r.gh.creates()).toHaveLength(0)
    expect(r.out).toBe('')
    expect(r.err).toContain('## Overlap')
    expect(r.err).toContain('#5 "Sibling story"')
    expect(r.err).toContain('#6 "Cites the file"')
    expect(r.err).toContain('nothing was created')
  })

  it('names only the candidates the body leaves without a line', async () => {
    const r = await file(withOverlap('extends #5'))
    expect(r.code).not.toBe(0)
    expect(r.err).toContain('#6 "Cites the file"')
    expect(r.err).not.toContain('#5 "Sibling story"')
    expect(r.gh.creates()).toHaveLength(0)
  })

  it('files the story when each candidate has a supersedes, extends or distinct-from line', async () => {
    const r = await file(withOverlap('extends #5: adds the second half', 'distinct from #6: a different file'))
    expect(r.code).toBe(0)
    expect(r.gh.creates()).toHaveLength(1)
    expect(r.out).toBe(`https://github.com/${REPO}/issues/9\n`)
  })

  it('refuses a distinct-from line that gives no reason', async () => {
    const r = await file(withOverlap('extends #5', 'distinct from #6'))
    expect(r.code).not.toBe(0)
    expect(r.err).toContain('#6 "Cites the file"')
    expect(r.gh.creates()).toHaveLength(0)
  })

  it('does not count an Overlap line that sits outside the ## Overlap section', async () => {
    const r = await file(`${BODY}\nextends #5\n\n## Related\n\n- supersedes #6\n`)
    expect(r.code).not.toBe(0)
    expect(r.gh.creates()).toHaveLength(0)
  })

  it('files with no ## Overlap line when the lookup finds no candidate', async () => {
    const r = await file(BODY, () => undefined)
    expect(r.code).toBe(0)
    expect(r.gh.creates()).toHaveLength(1)
  })

  it('exits non-zero and creates nothing when the lookup itself fails', async () => {
    const r = await file(withOverlap('extends #5'), (gh) => {
      seed(gh)
      gh.failOn.push(['api', 'repos/o/r/issues/1/sub_issues?per_page=100'])
    })
    expect(r.code).not.toBe(0)
    expect(r.gh.creates()).toHaveLength(0)
    expect(r.err).toContain('nothing was created')
  })

  it('files the story, then closes the superseded story as not planned with a comment linking the new one', async () => {
    const r = await file(withOverlap('supersedes #5', 'distinct from #6: a different file'))
    expect(r.code).toBe(0)
    expect(r.out).toBe(`https://github.com/${REPO}/issues/9\n`)
    const created = r.gh.calls.findIndex((c) => c[0] === 'issue' && c[1] === 'create')
    const closed = r.gh.calls.findIndex((c) => c[0] === 'issue' && c[1] === 'close')
    expect(created).toBeGreaterThanOrEqual(0)
    expect(closed).toBeGreaterThan(created)
    expect(r.gh.closes).toHaveLength(1)
    expect(r.gh.closes[0]).toMatchObject({ number: 5, reason: 'not planned' })
    expect(r.gh.closes[0]?.comment).toContain(`https://github.com/${REPO}/issues/9`)
    expect(r.gh.issues.find((i) => i.number === 5)?.state).toBe('closed')
    expect(r.gh.issues.find((i) => i.number === 6)).toBeUndefined()
  })

  it('closes nothing for an extends or distinct-from line', async () => {
    const r = await file(withOverlap('extends #5', 'distinct from #6: a different file'))
    expect(r.code).toBe(0)
    expect(r.gh.closes).toEqual([])
  })

  it('prints the new URL and names the story it could not close when the close fails after the issue exists', async () => {
    const r = await file(withOverlap('supersedes #5', 'distinct from #6: a different file'), (gh) => {
      seed(gh)
      gh.failOn.push(['issue', 'close'])
    })
    expect(r.code).not.toBe(0)
    expect(r.out).toBe(`https://github.com/${REPO}/issues/9\n`)
    expect(r.err).toContain('#5')
    expect(r.err).toContain('Filing again would create a second issue')
  })

  it('refuses a supersedes line that names an open PR, since a PR is not closed as not planned', async () => {
    const r = await file(withOverlap('extends #5', 'supersedes #6'), (gh) => {
      seed(gh, { path: false })
      gh.openPrs = [{ number: 6, title: 'Touches the file', headRefName: 'story/x', body: '', files: [{ path: 'src/cli.ts' }] }]
    })
    expect(r.code).not.toBe(0)
    expect(r.err).toContain('#6')
    expect(r.err).toContain('PR')
    expect(r.gh.creates()).toHaveLength(0)
  })
})

describe('docketship done-check --lint with --repo and --parent', () => {
  async function lint(body: string, extra: string[] = ['--repo', REPO, '--parent', '1']) {
    const gh = new FakeFilingGh(REPO, 9)
    gh.seedEpic('EPIC: Sample', 1)
    seed(gh)
    const out: string[] = []
    const err: string[] = []
    const code = await lintMain(['body.md', ...extra], () => body, { gh: gh.port, now: NOW, out: (t) => out.push(t), err: (t) => err.push(t) })
    return { code, out: out.join(''), err: err.join('') }
  }

  it('reports each candidate with no ## Overlap line and exits 1', async () => {
    const r = await lint(BODY)
    expect(r.code).toBe(1)
    expect(r.out).toContain('overlap:')
    expect(r.out).toContain('#5 "Sibling story"')
    expect(r.out).toContain('#6 "Cites the file"')
    expect(r.out).toContain('2 findings')
  })

  it('exits 0 when each candidate has an Overlap line', async () => {
    const r = await lint(withOverlap('extends #5', 'distinct from #6: a different file'))
    expect(r.code).toBe(0)
    expect(r.out).toContain('0 findings')
  })

  it('leaves the story out of its own candidates when --number names it', async () => {
    const r = await lint(withOverlap('distinct from #6: a different file'), ['--repo', REPO, '--parent', '1', '--number', '5'])
    expect(r.code).toBe(0)
  })

  it('checks no overlap without --repo and --parent, as before', async () => {
    const r = await lint(BODY, [])
    expect(r.code).toBe(0)
  })

  it('exits 2 when --repo comes without --parent', async () => {
    const r = await lint(BODY, ['--repo', REPO])
    expect(r.code).toBe(2)
    expect(r.err).toContain('--parent')
  })
})
