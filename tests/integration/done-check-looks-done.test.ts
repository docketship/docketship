import { describe, expect, it, vi } from 'vitest'
import type { DoneCheckIo } from '../../src/done-check/done-check.js'
import { runLooksDone } from '../../src/done-check/looks-done-run.js'
import { RunError } from '../../src/ports/index.js'
import { fakeGitHub } from '../helpers/fakes/github.js'
import { sourceReply, type SourceFixture } from '../helpers/done-check-source.js'
import { tmpDir } from '../helpers/tmp.js'

// docketship#167: the agent dry-runs an open story's Done-when at a merge commit. It reads the story body through the same trust check as done-check, runs the `cmd:` items and the
// `test:` items that name a test file in a scratch checkout of the merge commit, and writes nothing to GitHub: no status, no comment, no body edit.

const MERGE = 'b'.repeat(39) + '2'
const OUTSIDE = { login: 'mallory', association: 'NONE' }

const bodyOf = (items: string[]): string => `## Done when\n\n${items.join('\n')}\n\n## Won't\n\n- Nothing.\n`

function setup(story: SourceFixture, opts: { comments?: string; exec?: (command: string) => { code: number | null; output: string } } = {}) {
  const calls: string[][] = []
  const commands: string[] = []
  const dir = tmpDir('looks-done-')
  const exec = vi.fn(async (command: string) => {
    commands.push(command)
    return opts.exec?.(command) ?? { code: 0 as number | null, output: 'ok' }
  })
  const io: DoneCheckIo = {
    gh: fakeGitHub({
      run: (args) => {
        calls.push([...args])
        const source = sourceReply(args, { 7: story })
        if (source !== null) return source
        if (args[0] === 'api' && String(args[1]).endsWith('/issues/7/comments')) return opts.comments ?? ''
        // No login is a collaborator and the repo has no `.github/docketship.yml`.
        if (/^repos\/o\/r\/collaborators\//.test(String(args[1])) || args.some((arg) => arg.endsWith('/contents/.github/docketship.yml'))) throw new RunError('gh: Not Found (HTTP 404)', { code: 1, stderr: 'gh: Not Found (HTTP 404)', stdout: 'HTTP/2.0 404 Not Found\r\n\r\n{}' })
        return ''
      },
    }),
    checkout: async () => ({ dir, cleanup: async () => {} }),
    checkoutAt: async () => ({ dir, cleanup: async () => {} }),
    exec,
    nodeBinDir: () => '/usr/bin',
    pathExists: () => true,
    out: () => {},
    err: () => {},
  }
  return { io, calls, commands, exec }
}

/** The `gh` calls that change GitHub: a PR or issue subcommand, or an `api` call with a method or a field (the GraphQL read of a body is a query, not a write). */
const writes = (calls: string[][]): string[][] =>
  calls.filter((c) => (c[0] === 'api' ? c[1] !== 'graphql' && (c.includes('-X') || c.includes('-f') || c.includes('-F')) : (c[0] === 'pr' && c[1] === 'comment') || c[0] === 'issue'))

describe('runLooksDone (docketship#167)', () => {
  it('reports each passing cmd: and test: item and writes nothing to GitHub', async () => {
    const { io, calls, commands } = setup({ body: bodyOf(['- `cmd:` `./check.sh` exits 0', '- `test:` `tests/unit/a.test.ts` asserts the card', '- `owner:` look at the card', '', '- Evidence: `tests/unit/a.test.ts` passes at head']) }, { comments: 'accepted: nothing here' })
    const run = await runLooksDone(io, { repo: 'o/r', story: 7, pr: 9, sha: MERGE })
    expect(run.kind).toBe('ran')
    if (run.kind !== 'ran') return
    expect(run.report.passing).toEqual(['cmd: `./check.sh` exits 0', 'test: `tests/unit/a.test.ts` asserts the card'])
    expect(run.report.failing).toEqual([])
    expect(run.report.ownerOpen).toEqual(['look at the card'])
    expect(commands.some((c) => c.includes('./check.sh'))).toBe(true)
    expect(commands.some((c) => c.includes('vitest run') && c.includes('tests/unit/a.test.ts'))).toBe(true)
    expect(writes(calls)).toEqual([])
  })

  it('leaves a test: item unrun when no Evidence line names its test file, so an existing file alone proves nothing (docketship#183)', async () => {
    const { io, commands } = setup({ body: bodyOf(['- `test:` `tests/unit/a.test.ts` asserts the card']) })
    const run = await runLooksDone(io, { repo: 'o/r', story: 7, pr: 9, sha: MERGE })
    if (run.kind !== 'ran') throw new Error('expected a run')
    expect(run.report.passing).toEqual([])
    expect(run.report.notRun).toEqual(['test: `tests/unit/a.test.ts` asserts the card (no Evidence line names the test file)'])
    expect(commands.some((c) => c.includes('vitest'))).toBe(false)
  })

  it('reports a failing item as failing, so the hub shows no card', async () => {
    const { io } = setup({ body: bodyOf(['- `cmd:` `./check.sh` exits 0', '- `cmd:` `./other.sh` exits 0']) }, { exec: (command) => (command.includes('other.sh') ? { code: 1, output: 'boom' } : { code: 0, output: 'ok' }) })
    const run = await runLooksDone(io, { repo: 'o/r', story: 7, pr: 9, sha: MERGE })
    if (run.kind !== 'ran') throw new Error('expected a run')
    expect(run.report.passing).toEqual(['cmd: `./check.sh` exits 0'])
    expect(run.report.failing).toEqual(['cmd: `./other.sh` exits 0'])
  })

  it('leaves journey:, post-deploy and test:-without-a-file items unrun and names them', async () => {
    const { io, commands } = setup({ body: bodyOf(['- `cmd:` `./check.sh` exits 0', '- `journey:` picker/needs-card', '- `cmd:` post-deploy `curl -sf https://example.com/health`', '- `test:` the card reads well']) })
    const run = await runLooksDone(io, { repo: 'o/r', story: 7, pr: 9, sha: MERGE })
    if (run.kind !== 'ran') throw new Error('expected a run')
    expect(run.report.notRun).toHaveLength(3)
    expect(commands.filter((c) => c.includes('curl'))).toEqual([])
  })

  it('checks nothing out when no item can run', async () => {
    const { io, exec } = setup({ body: bodyOf(['- `owner:` look at the card', '- `test:` the card reads well']) })
    const run = await runLooksDone(io, { repo: 'o/r', story: 7, pr: 9, sha: MERGE })
    expect(run).toMatchObject({ kind: 'ran', report: { passing: [], failing: [] } })
    expect(exec).not.toHaveBeenCalled()
  })

  it('runs no command from a body an outside login last edited', async () => {
    const { io, exec } = setup({ body: bodyOf(['- `cmd:` `./check.sh` exits 0']), edits: [{ login: OUTSIDE.login, at: '2026-11-12T10:00:00Z' }] })
    const run = await runLooksDone(io, { repo: 'o/r', story: 7, pr: 9, sha: MERGE })
    expect(run.kind).toBe('untrusted')
    expect(exec).not.toHaveBeenCalled()
  })
})
