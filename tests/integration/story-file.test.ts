// #4312: `docketship story file <owner/repo> --parent <epic> --title <t> --body-file <f>` files a story under its epic and writes its `## Related` section before it prints the URL.
import { describe, expect, it } from 'vitest'
import { runStoryFile } from '../../src/cli/commands/story-file-cli.js'
import { FakeFilingGh } from '../helpers/fake-filing-gh.js'

const NOW = new Date('2026-11-27T12:00:00Z')
const REPO = 'o/r'
const BODY = 'Touches `src/cli.ts`.\n\n## Done when\n\n- test: x\n\n## Won\'t\n\n- y\n'

async function run(argv: string[], options: { body?: string; setup?: (gh: FakeFilingGh) => void } = {}) {
  const gh = new FakeFilingGh(REPO, 9)
  gh.seedEpic('EPIC: Sample', 1)
  options.setup?.(gh)
  const out: string[] = []
  const err: string[] = []
  const code = await runStoryFile(argv, { gh: gh.port, now: NOW, readFile: () => options.body ?? BODY, out: (t) => out.push(t), err: (t) => err.push(t) })
  return { gh, code, out: out.join(''), err: err.join('') }
}

const ARGS = [REPO, '--parent', '1', '--title', 'feat: a story', '--body-file', 'body.md']

describe('docketship story file', () => {
  it('creates the issue as a sub-issue of the epic, writes ## Related from the lookup, and prints the URL last', async () => {
    // #166: a candidate needs an `## Overlap` line before the story files.
    const body = `${BODY}\n## Overlap\n\n- extends #5\n- distinct from #6: another file\n`
    const r = await run(ARGS, {
      body,
      setup: (gh) => {
        gh.issues.push({ number: 5, title: 'Sibling', body: '', labels: [], state: 'open', parent: 1, comments: [] })
        gh.pathHits = [{ number: 6, title: 'Cites the file', state: 'OPEN', closedAt: null }]
      },
    })
    expect(r.code).toBe(0)
    const created = r.gh.creates()
    expect(created).toHaveLength(1)
    // The link is its own call, so a failed link cannot swallow the URL the create prints.
    expect(created[0]).toEqual(['issue', 'create', '--repo', REPO, '--title', 'feat: a story', '--body', body])
    expect(r.gh.calls).toContainEqual(['api', `repos/${REPO}/issues/1/sub_issues`, '-X', 'POST', '-F', 'sub_issue_id=5000009'])
    const filed = r.gh.issues.find((i) => i.number === 9)
    expect(filed?.parent).toBe(1)
    expect(filed?.body.startsWith(body)).toBe(true)
    expect(filed?.body).toMatch(/\n## Related\n/)
    expect(filed?.body).toContain('- #5: Sibling (same epic #1). unjudged')
    expect(filed?.body).toContain('- #6: Cites the file (cites src/cli.ts). unjudged')
    // The PATCH that writes Related lands before the URL is printed.
    expect(r.gh.calls.some((c) => c.includes('PATCH'))).toBe(true)
    expect(r.out).toBe(`https://github.com/${REPO}/issues/9\n`)
  })

  it('exits non-zero and creates no issue when the parent already holds 100 sub-issues', async () => {
    const r = await run(ARGS, { setup: (gh) => gh.holdSubIssues(1, 100) })
    expect(r.code).not.toBe(0)
    expect(r.gh.creates()).toHaveLength(0)
    expect(r.gh.issues).toHaveLength(0)
    expect(r.err).toContain('epic #1 already holds 100 sub-issues')
    expect(r.err).toContain('nothing was created')
    expect(r.out).toBe('')
  })

  it('files under a parent that holds 99 sub-issues', async () => {
    const r = await run(ARGS, { setup: (gh) => gh.holdSubIssues(1, 99) })
    expect(r.code).toBe(0)
    expect(r.gh.issues[0]?.parent).toBe(1)
  })

  it('prints the new issue URL and says it has no parent when the link fails after the issue exists', async () => {
    const r = await run(ARGS, { setup: (gh) => void (gh.failLink = true) })
    expect(r.code).not.toBe(0)
    expect(r.gh.issues[0]?.parent).toBeNull()
    expect(r.out).toBe(`https://github.com/${REPO}/issues/9\n`)
    expect(r.err).toContain(`https://github.com/${REPO}/issues/9`)
    expect(r.err).toContain('has no parent')
    expect(r.err).toContain('HTTP 502')
    expect(r.err).toContain(`gh issue edit 9 --repo ${REPO} --parent <epic number>`)
    // The orphan still gets its Related section, so linking it is the only repair left.
    expect(r.gh.issues[0]?.body).toMatch(/\n## Related\n/)
  })

  it('prints the new issue URL when the read for the link fails', async () => {
    const r = await run(ARGS, { setup: (gh) => void gh.failOn.push(['api', 'repos/o/r/issues/9']) })
    expect(r.code).not.toBe(0)
    expect(r.out).toBe(`https://github.com/${REPO}/issues/9\n`)
    expect(r.err).toContain('has no parent')
  })

  it('prints the new issue URL when the ## Related patch fails after the issue is linked', async () => {
    const r = await run(ARGS, { setup: (gh) => void gh.failOn.push(['api', 'repos/o/r/issues/9', '-X', 'PATCH']) })
    expect(r.code).not.toBe(0)
    expect(r.gh.issues[0]?.parent).toBe(1)
    expect(r.out).toBe(`https://github.com/${REPO}/issues/9\n`)
    expect(r.err).toContain('## Related section was not written')
    expect(r.err).not.toContain('has no parent')
  })

  it('writes the search the lookup ran when it finds no candidate', async () => {
    const r = await run(ARGS)
    expect(r.code).toBe(0)
    expect(r.gh.issues[0]?.body).toMatch(/## Related\n\n- none found: siblings under epic #1; issues/)
  })

  it('keeps a ## Related section the body already carries and patches nothing', async () => {
    const body = `${BODY}\n## Related\n\n- #4: shared file. agrees\n`
    const r = await run(ARGS, { body })
    expect(r.code).toBe(0)
    expect(r.gh.issues[0]?.body).toBe(body)
    expect(r.gh.calls.some((c) => c.includes('PATCH'))).toBe(false)
  })

  it('still prints the URL and writes a lookup-failed Related line when the lookup fails after the issue exists', async () => {
    const r = await run(ARGS, { setup: (gh) => void gh.failOn.push(['api', 'repos/o/r/issues/9/parent']) })
    expect(r.code).toBe(0)
    expect(r.gh.issues[0]?.body).toMatch(/## Related\n\n- lookup failed: /)
    expect(r.out).toBe(`https://github.com/${REPO}/issues/9\n`)
  })

  it('exits non-zero and creates nothing with no --parent', async () => {
    const r = await run([REPO, '--title', 't', '--body-file', 'body.md'])
    expect(r.code).not.toBe(0)
    expect(r.err).toContain('--parent')
    expect(r.gh.creates()).toHaveLength(0)
    expect(r.out).toBe('')
  })

  it('exits non-zero and creates nothing when the body has no ## Done when', async () => {
    const r = await run(ARGS, { body: 'No sections here.\n' })
    expect(r.code).not.toBe(0)
    expect(r.err).toContain('## Done when')
    expect(r.gh.creates()).toHaveLength(0)
  })

  it('exits non-zero and creates nothing for a --parent that is not an issue number', async () => {
    const r = await run([REPO, '--parent', 'epic', '--title', 't', '--body-file', 'body.md'])
    expect(r.code).not.toBe(0)
    expect(r.gh.creates()).toHaveLength(0)
  })

  it('passes each --label to the create call', async () => {
    const r = await run([...ARGS, '--label', 'self-heal', '--label', 'approved'])
    expect(r.gh.creates()[0]).toContain('self-heal')
    expect(r.gh.creates()[0]).toContain('approved')
  })
})

// #4517: one failing test was filed as four stories in 15 minutes. A red-check story whose body names a test file an open red-check story already names
// is refused before `gh issue create` runs.
describe('docketship story file --label mechanical/red-check', () => {
  const RED = 'mechanical/red-check'
  const RED_ARGS = [...ARGS, '--label', RED]
  // #166: the open story #5 these tests seed sits under the same epic, so it is a candidate and needs an `## Overlap` line.
  const redBody = (test: string) => `The \`${test}\` run fails on develop.\n\n## Done when\n\n- test: \`${test}\` passes\n\n## Won't\n\n- y\n\n## Overlap\n\n- distinct from #5: another test file\n`
  const openRed = (gh: FakeFilingGh, number: number, body: string, labels: string[] = [RED], state: 'open' | 'closed' = 'open') =>
    void gh.issues.push({ number, title: `red ${number}`, body, labels, state, parent: 1, comments: [] })

  it('exits non-zero, prints the open story URL, and creates no issue when an open red-check story names the same test file', async () => {
    const r = await run(RED_ARGS, { body: redBody('tests/unit/example.test.ts'), setup: (gh) => openRed(gh, 5, redBody('tests/unit/example.test.ts')) })
    expect(r.code).not.toBe(0)
    expect(r.err).toContain(`https://github.com/${REPO}/issues/5`)
    expect(r.gh.creates()).toHaveLength(0)
    expect(r.out).toBe('')
  })

  it('matches a test file the open story names without backticks or with a line suffix', async () => {
    const r = await run(RED_ARGS, { body: redBody('tests/unit/example.test.ts'), setup: (gh) => openRed(gh, 5, 'Fails in tests/unit/example.test.ts:42 on Node 24.\n') })
    expect(r.code).not.toBe(0)
    expect(r.gh.creates()).toHaveLength(0)
  })

  it('files the story when the open red-check story names a different test file', async () => {
    const r = await run(RED_ARGS, { body: redBody('tests/unit/example.test.ts'), setup: (gh) => openRed(gh, 5, redBody('tests/unit/other.test.ts')) })
    expect(r.code).toBe(0)
    expect(r.gh.creates()).toHaveLength(1)
  })

  it('files the story when the story that names the same test file is closed', async () => {
    const r = await run(RED_ARGS, { body: redBody('tests/unit/example.test.ts'), setup: (gh) => openRed(gh, 5, redBody('tests/unit/example.test.ts'), [RED], 'closed') })
    expect(r.code).toBe(0)
    expect(r.gh.creates()).toHaveLength(1)
  })

  it('files the story when the open story that names the same test file carries no red-check label', async () => {
    const r = await run(RED_ARGS, { body: redBody('tests/unit/example.test.ts'), setup: (gh) => openRed(gh, 5, redBody('tests/unit/example.test.ts'), ['bug']) })
    expect(r.code).toBe(0)
    expect(r.gh.creates()).toHaveLength(1)
  })

  it('looks nothing up for a story without the red-check label', async () => {
    const r = await run(ARGS, { body: redBody('tests/unit/example.test.ts'), setup: (gh) => openRed(gh, 5, redBody('tests/unit/example.test.ts')) })
    expect(r.code).toBe(0)
    expect(r.gh.creates()).toHaveLength(1)
  })

  it('files the story when the duplicate lookup itself fails, since a refused filing loses the follow-up', async () => {
    const r = await run(RED_ARGS, { body: redBody('tests/unit/example.test.ts'), setup: (gh) => void gh.failOn.push(['issue', 'list', '--repo', REPO, '--label']) })
    expect(r.code).toBe(0)
    expect(r.gh.creates()).toHaveLength(1)
  })
})
