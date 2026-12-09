import { describe, expect, it } from 'vitest'
import { RunError, type Program } from '../../src/ports/types.js'
import { raptorMain } from '../../src/cli/commands/raptor-cli.js'
import { CandidateReportSchema } from '../../src/raptor/types.js'

// reqts/raptor-review.md, inner step: `docketship raptor candidates` prints a short ranked list a story thread reads instead of its diff.

const SHA = 'abc1234def5678abc1234def5678abc1234def56'

// A scripted git: three added exports in src/c.ts, none called elsewhere, the first named by one test.
function scriptedGit(): Program {
  const run = (args: readonly string[]): { stdout: string; stderr: string } => {
    const [sub] = args
    if (sub === 'diff') return { stdout: '5\t1\tsrc/c.ts\n', stderr: '' }
    if (sub === 'show') {
      // The file is new in the diff: it exists at HEAD and not at the base ref.
      if (!args[1]?.startsWith('HEAD:')) throw new RunError('no such path', { code: 128 })
      return { stdout: 'export const x = 1\nexport const y = 2\nexport const z = 3\n', stderr: '' }
    }
    if (sub === 'grep') {
      const symbol = args[args.indexOf('-e') + 1]
      if (symbol === 'x') return { stdout: 'HEAD:src/c.ts\nHEAD:tests/c.test.ts\n', stderr: '' }
      throw new RunError('no match', { code: 1 })
    }
    if (sub === 'log') return { stdout: `${SHA}\n`, stderr: '' }
    throw new Error(`unscripted git ${args.join(' ')}`)
  }
  return { run: async (args) => run(args), runSync: run }
}

function capture(): { out: string[]; err: string[]; io: { out(line: string): void; err(line: string): void } } {
  const out: string[] = []
  const err: string[] = []
  return { out, err, io: { out: (line) => out.push(line), err: (line) => err.push(line) } }
}

describe('raptorMain candidates', () => {
  it('prints the header, one line per candidate, and the footer', async () => {
    const { out, err, io } = capture()
    const code = await raptorMain(['candidates', '--base', 'origin/develop', '--head', 'HEAD', '--limit', '2'], io, { git: scriptedGit(), cwd: '/repo' })
    expect(code).toBe(0)
    expect(err).toEqual([])
    expect(out).toEqual([
      'raptor candidates origin/develop..HEAD: 1 files, +5 -1',
      '55 src/c.ts y tests=no added-by=abc1234',
      '55 src/c.ts z tests=no added-by=abc1234',
      '1 more candidates not shown',
    ])
  })

  it('--json prints one parseable report cut to the limit', async () => {
    const { out, io } = capture()
    const code = await raptorMain(['candidates', '--base', 'a', '--head', 'HEAD', '--limit', '1', '--json'], io, { git: scriptedGit(), cwd: '/repo' })
    expect(code).toBe(0)
    expect(out).toHaveLength(1)
    const report = CandidateReportSchema.parse(JSON.parse(out[0]!))
    expect(report.candidates).toHaveLength(1)
    expect(report.candidates[0]?.symbol).toBe('y')
  })

  it('a missing --head prints usage and returns 2', async () => {
    const { err, io } = capture()
    const code = await raptorMain(['candidates', '--base', 'a'], io, { git: scriptedGit(), cwd: '/repo' })
    expect(code).toBe(2)
    expect(err).toEqual(['usage: raptor candidates --base <ref> --head <ref> [--limit <n>] [--json]'])
  })

  it('an unknown ref prints one raptor: git failed line and returns 1', async () => {
    const git: Program = {
      run: async () => {
        throw new RunError('git failed', { stderr: "\nfatal: bad revision 'nope'\n", code: 128 })
      },
      runSync: () => {
        throw new Error('unused')
      },
    }
    const { err, io } = capture()
    const code = await raptorMain(['candidates', '--base', 'nope', '--head', 'HEAD'], io, { git, cwd: '/repo' })
    expect(code).toBe(1)
    expect(err).toEqual(["raptor: git failed: fatal: bad revision 'nope'"])
  })
})
