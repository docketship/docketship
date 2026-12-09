import fs from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { findCandidates } from '../../src/raptor/candidate-finder.js'
import { nodeGit } from '../../src/adapters/node.js'
import type { Program } from '../../src/ports/types.js'
import { copyFixture, fixtureTemplate, type FixtureGit } from '../helpers/git-fixture.js'
import { tmpDir } from '../helpers/tmp.js'

// reqts/raptor-review.md, `candidate-finder`: exports a diff added that no other src file names, over a real git repo.
// Tags: v0 is the base, v1 adds src/c.ts and removes src/e.ts, v2 adds src/g.ts and src/h.ts, v3 adds one export to src/b.ts.

function write(dir: string, file: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
  fs.writeFileSync(path.join(dir, file), text)
}

function commit(git: FixtureGit, message: string, tag: string): void {
  git(['add', '-A'])
  git(['commit', '-q', '-m', message])
  git(['tag', tag])
}

const template = fixtureTemplate('raptor-candidates', (dir, git) => {
  git(['init', '-q', '-b', 'main'])
  write(dir, 'src/a.ts', 'export const used = 1\n')
  write(dir, 'src/b.ts', "import { used } from './a.js'\nexport const twice = used * 2\n")
  write(dir, 'src/e.ts', 'export const gone = 1\n')
  commit(git, 'base', 'v0')

  write(dir, 'src/a.ts', 'export const used = 2\n')
  write(dir, 'src/c.ts', 'export function orphan() { return 1 }\nexport const usedByTest = 2\n')
  write(dir, 'tests/c.test.ts', "import { usedByTest } from '../src/c.js'\nconsole.log(usedByTest)\n")
  fs.rmSync(path.join(dir, 'src/e.ts'))
  commit(git, 'head', 'v1')

  write(dir, 'src/h.ts', 'export const quiet = 1\n')
  write(dir, 'src/g.ts', '// mentions quiet in a comment\nexport const g = 1\n')
  commit(git, 'third', 'v2')

  write(dir, 'src/b.ts', "import { used } from './a.js'\nexport const twice = used * 2\nexport const fresh = used + 1\n")
  commit(git, 'fourth', 'v3')
})

let dir: string
const git: Program = nodeGit()

function rev(ref: string): string {
  return git.runSync(['rev-parse', ref], { cwd: dir }).stdout.trim()
}

beforeEach(() => {
  dir = tmpDir('raptor-candidates-')
  copyFixture(template, dir)
})
describe('findCandidates', () => {
  it('reports orphan and usedByTest in score order', async () => {
    const report = await findCandidates({ base: 'v0', head: 'v1', cwd: dir }, git)
    const head = rev('v1')
    expect(report).toEqual({
      base: 'v0',
      head: 'v1',
      files: 3,
      added: 3,
      deleted: 2,
      candidates: [
        { kind: 'dead-export', path: 'src/c.ts', symbol: 'orphan', score: 52, testsMention: false, addedBy: head },
        { kind: 'dead-export', path: 'src/c.ts', symbol: 'usedByTest', score: 2, testsMention: true, addedBy: head },
      ],
    })
  })

  it('a deleted file yields no candidate and no error', async () => {
    const report = await findCandidates({ base: 'v0', head: 'v1', cwd: dir }, git)
    expect(report.candidates.map((candidate) => candidate.path)).not.toContain('src/e.ts')
  })

  it('base equal to head is empty', async () => {
    const report = await findCandidates({ base: 'v1', head: 'v1', cwd: dir }, git)
    expect(report).toEqual({ base: 'v1', head: 'v1', files: 0, added: 0, deleted: 0, candidates: [] })
  })

  it('an old unused export in a touched file is not a candidate, only the new one is', async () => {
    const report = await findCandidates({ base: 'v2', head: 'v3', cwd: dir }, git)
    expect(report).toEqual({
      base: 'v2',
      head: 'v3',
      files: 1,
      added: 1,
      deleted: 0,
      candidates: [{ kind: 'dead-export', path: 'src/b.ts', symbol: 'fresh', score: 51, testsMention: false, addedBy: rev('v3') }],
    })
  })

  it("a symbol named in another src file's comment counts as a caller", async () => {
    const report = await findCandidates({ base: 'v1', head: 'v2', cwd: dir }, git)
    expect(report).toEqual({
      base: 'v1',
      head: 'v2',
      files: 2,
      added: 3,
      deleted: 0,
      candidates: [{ kind: 'dead-export', path: 'src/g.ts', symbol: 'g', score: 52, testsMention: false, addedBy: rev('v2') }],
    })
  })
})
