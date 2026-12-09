// #443: a Start names its worktree from the epic prefix committed on origin/develop, not from the docs/goals the project's working tree holds.
// The project here is a real clone: develop commits epic 1000 as `WID`, while its working tree sits on a feature branch with no docs/goals at all.
import fs, { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { readDevelopEpicPrefixes } from '../../src/producer/issue-graph/develop-epic-prefixes.js'
import { realTmpDir } from '../helpers/tmp.js'
import { git } from '../helpers/git-fixture.ts'

const fence = (lines: string[]): string => `\`\`\`yaml\n${lines.join('\n')}\n\`\`\`\n`

/** A clone whose origin/develop commits docs/goals naming epic 1000 `WID`, checked out on a feature branch that deletes docs/goals. */
function projectOnFeatureBranch(): string {
  const dir = realTmpDir('start-epic-prefix-')
  git(dir, 'init', '-q', '--bare', '-b', 'develop', join(dir, 'origin.git'))
  const project = join(dir, 'project')
  git(dir, 'clone', '-q', join(dir, 'origin.git'), project)
  git(project, 'config', 'user.email', 't@example.com')
  git(project, 'config', 'user.name', 'T')
  mkdirSync(join(project, 'docs', 'goals'), { recursive: true })
  writeFileSync(join(project, 'docs', 'goals', 'EPICS.md'), fence(['tracker: github acme/widgets']))
  writeFileSync(join(project, 'docs', 'goals', 'epic-WID.md'), fence(['id: WID', 'issue: 1000']))
  git(project, 'add', '.')
  git(project, 'commit', '-q', '-m', 'goals')
  git(project, 'push', '-q', 'origin', 'HEAD:develop')
  git(project, 'fetch', '-q', 'origin')
  git(project, 'checkout', '-q', '-b', 'feature/unrelated')
  git(project, 'rm', '-q', '-r', 'docs/goals')
  git(project, 'commit', '-q', '-m', 'drop goals')
  return project
}

describe('the epic prefix of a Start while the working tree is on another branch', () => {
  // docketship#2292: the hub's launch verbs take the prefix the rows read (`rows.epicPrefixes`, tests/integration/hub/row-parity.test.ts); the bridge's reader is this one.
  it('reads the epic prefix from origin/develop, not from the working tree', () => {
    const project = projectOnFeatureBranch()
    expect(readDevelopEpicPrefixes(project, 'acme/widgets')?.get(1000)).toBe('WID')
  })

  // docketship#2822: the hub reads the prefixes on every rows read; the walk up to `.git` is one statSync per directory level.
  // docketship#4362: a later read may stat the ref files (to see a moved ref without reading them), and nothing else.
  it('stats only the ref files on a second read, with no directory walk, and reads a moved ref', () => {
    const project = projectOnFeatureBranch()
    expect(readDevelopEpicPrefixes(project, 'acme/widgets')?.get(1000)).toBe('WID')

    const stat = vi.spyOn(fs, 'statSync')
    const otherStats = (): string[] => stat.mock.calls.map(([path]) => String(path)).filter((path) => !/\/\.git\/(refs\/remotes\/origin\/develop|refs\/heads\/develop|packed-refs)$/.test(path))
    try {
      expect(readDevelopEpicPrefixes(project, 'acme/widgets')?.get(1000)).toBe('WID')
      expect(otherStats()).toEqual([])

      git(project, 'checkout', '-q', 'develop')
      writeFileSync(join(project, 'docs', 'goals', 'epic-WID.md'), fence(['id: NEW', 'issue: 1000']))
      git(project, 'commit', '-q', '-am', 'rename the prefix')
      git(project, 'update-ref', 'refs/remotes/origin/develop', 'HEAD')
      expect(readDevelopEpicPrefixes(project, 'acme/widgets')?.get(1000)).toBe('NEW')
      expect(otherStats()).toEqual([])
    } finally {
      stat.mockRestore()
    }
  })
})
