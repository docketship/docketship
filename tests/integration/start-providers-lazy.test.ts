// docketship#2292: a Start that is not Auto never reads T3's provider cache; the bridge's starter reads it only on the Auto path.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import * as providerCache from '../../src/t3/provider-cache.js'
import { createStarter } from '../../src/launch/runners.js'
import type { StarterDeps } from '../../src/launch/start.js'
import type { ActionTarget } from '../../packages/hub/src/rows/action-target.js'
import { nodeGitRunner } from '../../src/launch/worktree.js'
import { copyFixture, fixtureTemplate, initBareRepo, type FixtureGit } from '../helpers/git-fixture.ts'
import { testConfig } from '../helpers/config.js'
import { realTmpDir, tmpDir } from '../helpers/tmp.js'
import { fakeT3 } from '../helpers/fakes/t3.js'

vi.mock('../../src/t3/provider-cache.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/t3/provider-cache.js')>()
  return { ...actual, resolveProviders: vi.fn(actual.resolveProviders) }
})

/** Bare origin with `main` and `develop`, and a project checkout cloned from it, on `main`. */
function buildProjectWithOriginDevelop(dir: string, g: FixtureGit): void {
  const commitWith = (cwd: string, message: string): void => {
    writeFileSync(join(cwd, `${message.replace(/\s+/g, '-')}.txt`), message)
    g(['add', '.'], cwd)
    g(['commit', '-q', '-m', message], cwd)
  }
  const origin = join(dir, 'origin.git')
  initBareRepo(g, origin)

  const seed = join(dir, 'seed')
  mkdirSync(seed, { recursive: true })
  g(['init', '-q', '-b', 'main'], seed)
  g(['config', 'user.email', 'test@example.com'], seed)
  g(['config', 'user.name', 'Test'], seed)
  commitWith(seed, 'seed')
  g(['remote', 'add', 'origin', origin], seed)
  g(['push', '-q', 'origin', 'main'], seed)
  g(['checkout', '-q', '-b', 'develop'], seed)
  commitWith(seed, 'on develop')
  g(['push', '-q', 'origin', 'develop'], seed)

  const root = join(dir, 'project')
  g(['clone', '-q', origin, root], dir)
  g(['config', 'user.email', 'test@example.com'], root)
  g(['config', 'user.name', 'Test'], root)
  g(['checkout', '-q', 'main'], root)
}

const originDevelopTemplate = fixtureTemplate('picker-start-worktree-origin-develop', buildProjectWithOriginDevelop)

function makeProjectWithOriginDevelop(dir: string): string {
  copyFixture(originDevelopTemplate, dir)
  return join(dir, 'project')
}

describe('a Start that is not Auto', () => {
  it('reads no provider cache', async () => {
    const dir = realTmpDir('picker-lazy-')
    const root = makeProjectWithOriginDevelop(dir)
    const { t3 } = fakeT3({ projects: [root], lists: true })
    const option: ActionTarget = { id: 'EP-518', project: root, rung: 'story', title: 'story EP-518', status: 'ready', parentId: null, blockedBy: [], url: 'https://github.com/acme/widgets/issues/518' }
    let n = 0
    const config = testConfig({ stateDir: tmpDir('picker-state-'), prefsPath: join(tmpDir('picker-prefs-'), 'p.json'), workGraph: false })
    const deps: StarterDeps = { t3, config, git: nodeGitRunner(), newId: () => `id-${++n}`, now: () => '2026-11-06T12:00:00.000Z', sleep: async () => undefined, timing: () => undefined }
    vi.mocked(providerCache.resolveProviders).mockClear()
    await createStarter(deps, 'story')(option, {})
    expect(providerCache.resolveProviders).not.toHaveBeenCalled()
  }, 30_000)
})
