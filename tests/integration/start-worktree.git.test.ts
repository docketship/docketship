import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { Config, ThreadSettings } from '../../src/config/config.js'
import type { T3Client } from '../../src/t3/client.js'
import type { LaunchThreadInput } from '../../src/t3/rpc.js'
import { createStarter } from '../../src/launch/runners.js'
import type { StarterDeps } from '../../src/launch/start.js'
import type { ActionTarget } from '../../packages/hub/src/rows/action-target.js'
import { nodeGitRunner } from '../../src/launch/worktree.js'
import { copyFixture, fixtureTemplate, initBareRepo, type FixtureGit } from '../helpers/git-fixture.ts'
import { testConfig } from '../helpers/config.js'
import { realTmpDir, tmpDir } from '../helpers/tmp.js'
import { fakeT3 } from '../helpers/fakes/t3.js'

const T3_BASE = 'http://127.0.0.1:3773'

const SETTINGS: ThreadSettings = {
  modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' },
  runtimeMode: 'full-access',
  interactionMode: 'default',
}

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

/** A fake `T3Client` (PICKER-53: launchThread/deleteThread travel over `/ws`, not plain HTTP). */
function useT3(
  projectRoots: string[],
  onLaunch?: () => Error | undefined,
  threads: { id: string; projectId: string; worktreePath: string | null }[] = [],
): { t3: T3Client; launched: LaunchThreadInput[] } {
  // Issue #59: like T3 itself, the shell lists every thread launchThread created.
  const { t3, calls } = fakeT3({
    projects: projectRoots,
    shell: async () => ({ projects: projectRoots.map((workspaceRoot, i) => ({ id: `proj-${i}`, workspaceRoot })), threads }),
    lists: true,
    // The old stub recorded a launch before it threw, so `launched` here is every call.
    reject: () => onLaunch?.(),
  })
  return { t3, launched: calls }
}

function baseConfig(over: Partial<Config> = {}): Config {
  return testConfig({
    t3Url: T3_BASE,
    stateDir: tmpDir('picker-state-'),
    prefsPath: join(tmpDir('picker-prefs-'), 'p.json'),
    default: SETTINGS,
    workGraph: false,
    ...over,
  })
}

// docketship#2292: the starter runs directly here; the hub's launch verbs print no launch-timing line (the agent runs the launch, not the starter).
describe('creating an option worktree against a real repository', () => {

  it('#517: a Start over real git prints a launch-timing line that splits record, worktree and launch and names the slowest step', async () => {
    const dir = realTmpDir('picker-wt-')
    const root = makeProjectWithOriginDevelop(dir)
    const { t3 } = useT3([root])
    const option: ActionTarget = { id: 'EP-517', project: root, rung: 'story', title: 'story EP-517', status: 'ready', parentId: null, blockedBy: [], url: 'https://github.com/acme/widgets/issues/517' }
    const lines: string[] = []
    let n = 0
    const deps: StarterDeps = { t3, config: baseConfig(), git: nodeGitRunner(), newId: () => `id-${++n}`, now: () => '2026-11-06T12:00:00.000Z', sleep: async () => undefined, timing: (line) => void lines.push(line) }
    const info = vi.spyOn(console, 'info')
    try {
      await createStarter(deps, 'story')(option, {})
      // #636: the line prints once the listing reads finish, after the Start answered.
      await vi.waitFor(() => expect(lines.some((text) => text.startsWith('launch-timing'))).toBe(true))
      const line = lines.find((text) => text.startsWith('launch-timing'))
      process.stdout.write(`${line}\n`)
      expect(line).toMatch(/ record_ms=\d+ protocol_ms=\d+ shell_ms=\d+ policy_ms=\d+ worktree_ms=\d+ marker_ms=\d+ brief_ms=\d+ loop_lag_ms=\d+ git=\S+ slowest=(record|protocol|shell|policy|worktree|marker|brief|launch|listed)$/)
      // `git fetch origin`, `worktree add` and the checkout run real git, so the worktree step costs more than a millisecond-free fake.
      expect(Number(/ worktree_ms=(\d+)/.exec(line ?? '')?.[1])).toBeGreaterThan(0)
    } finally {
      info.mockRestore()
    }
  }, 30_000)



})
