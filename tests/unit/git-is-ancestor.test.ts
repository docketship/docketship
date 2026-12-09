import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { gitIsAncestor } from '../../src/cli/commands/verify-live.js'
import { tmpDir } from '../helpers/tmp.js'
import { git } from '../helpers/git-fixture.ts'

let dir: string
const sha: Record<string, string> = {}

function commit(name: string): void {
  writeFileSync(join(dir, name), name)
  git(dir, 'add', name)
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', name)
  sha[name] = git(dir, 'rev-parse', 'HEAD')
}

beforeAll(() => {
  dir = tmpDir('verify-live-git-')
  git(dir, 'init', '-q', '-b', 'main')
  commit('base')
  commit('merge')
  commit('later')
  git(dir, 'checkout', '-q', '-b', 'side', sha.base as string)
  commit('side')
})
describe('gitIsAncestor', () => {
  it('is true when the first commit is in the history of the second, abbreviated or not', async () => {
    expect(await gitIsAncestor(sha.merge as string, (sha.later as string).slice(0, 7), dir)).toBe(true)
  })

  it('is true for the same commit', async () => {
    expect(await gitIsAncestor(sha.merge as string, sha.merge as string, dir)).toBe(true)
  })

  it('is false when the second commit is older than the first', async () => {
    expect(await gitIsAncestor(sha.later as string, sha.merge as string, dir)).toBe(false)
  })

  it('is false on another line of history', async () => {
    expect(await gitIsAncestor(sha.merge as string, sha.side as string, dir)).toBe(false)
  })

  it('is false when git does not know the commit', async () => {
    expect(await gitIsAncestor(sha.merge as string, 'deadbee', dir)).toBe(false)
  })
})

describe('gitIsAncestor across checkouts', () => {
  let stale: string
  beforeAll(() => {
    stale = tmpDir('verify-live-stale-')
    git(stale, 'init', '-q', '-b', 'main')
  })
  it('is true when the first checkout has never fetched the commits and a later one has them', async () => {
    expect(await gitIsAncestor(sha.merge as string, sha.later as string, [stale, dir])).toBe(true)
  })

  it('is false when no checkout has the commits', async () => {
    expect(await gitIsAncestor(sha.merge as string, sha.later as string, [stale])).toBe(false)
  })

  it('is false when a checkout knows both commits and the first is not an ancestor, even if a later checkout is empty', async () => {
    expect(await gitIsAncestor(sha.later as string, sha.merge as string, [dir, stale])).toBe(false)
  })
})
