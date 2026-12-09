// A clone whose develop commits docs/goals naming one epic's prefix, for the tests that read epic prefixes from a develop commit. Every git call runs in a temp dir outside the repo.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { git } from './git-fixture.ts'
import { realTmpDir } from './tmp.js'

const fence = (lines: string[]): string => `\`\`\`yaml\n${lines.join('\n')}\n\`\`\`\n`

export interface PrefixEpic { repo: string; issue: number }

const writePrefix = (project: string, epic: PrefixEpic, prefix: string): void => {
  writeFileSync(join(project, 'docs', 'goals', 'epic-WID.md'), fence([`id: ${prefix}`, `issue: ${epic.issue}`]))
}

/** A clone whose origin/develop and local develop commit docs/goals naming `epic` `WID`, left checked out on develop. */
export function developCheckoutWithPrefix(epic: PrefixEpic): string {
  const dir = realTmpDir('epic-prefix-')
  git(dir, 'init', '-q', '--bare', '-b', 'develop', join(dir, 'origin.git'))
  const project = join(dir, 'project')
  git(dir, 'clone', '-q', join(dir, 'origin.git'), project)
  git(project, 'config', 'user.email', 't@example.com')
  git(project, 'config', 'user.name', 'T')
  mkdirSync(join(project, 'docs', 'goals'), { recursive: true })
  writeFileSync(join(project, 'docs', 'goals', 'EPICS.md'), fence([`tracker: github ${epic.repo}`]))
  writePrefix(project, epic, 'WID')
  git(project, 'add', '.')
  git(project, 'commit', '-q', '-m', 'goals')
  git(project, 'push', '-q', 'origin', 'HEAD:develop')
  git(project, 'fetch', '-q', 'origin')
  return project
}

/** Commits `prefix` as the epic's prefix on the checked-out HEAD (local develop unless the caller detached it). Moves no other ref. */
export function commitPrefix(project: string, epic: PrefixEpic, prefix: string): void {
  writePrefix(project, epic, prefix)
  git(project, 'commit', '-q', '-am', `prefix ${prefix}`)
}
