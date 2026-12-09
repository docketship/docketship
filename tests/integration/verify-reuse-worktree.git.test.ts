// #638: a second Verify on an epic reuses the worktree the first Verify left behind, over real git.
// docketship#2273: the tests call the verify runner on the epic row's action target, as the hub's `rows/{id}:verify` does (the agent runs the same worktree preparation),
// A refusal answered as 409 is the runner's rejection.
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createDefaultLauncher } from '../../src/launch/default-launcher.js'
import { createVerifier } from '../../src/launch/runners.js'
import type { StarterDeps } from '../../src/launch/start.js'
import { createLauncher } from '../../src/launch/launcher.js'
import { createLedger } from '../../src/launch/ledger.js'
import { openSnapshotStore } from '../../src/producer/runtime/storage.js'
import type { T3Client, T3Shell } from '../../src/t3/client.js'
import { nodeGitRunner } from '../../src/launch/worktree.js'
import { epicFacts, rowFeed, targetFor } from '../helpers/row-feed.js'
import { testConfig } from '../helpers/config.js'
import { realTmpDir } from '../helpers/tmp.js'
import { git } from '../helpers/git-fixture.ts'
import { fakeT3 } from '../helpers/fakes/t3.js'

const REPO = 'example-owner/docketship'
/** A clone of a bare origin whose develop holds one commit, so `refs/remotes/origin/develop` exists. */
function project(): { root: string; commitOnOrigin(name: string): string } {
  const dir = realTmpDir('verify-reuse-')
  git(dir, 'init', '-q', '--bare', '-b', 'develop', join(dir, 'origin.git'))
  const root = join(dir, 'project')
  git(dir, 'clone', '-q', join(dir, 'origin.git'), root)
  git(root, 'config', 'user.email', 't@example.com')
  git(root, 'config', 'user.name', 'T')
  writeFileSync(join(root, '.gitignore'), '.worktrees/\n')
  git(root, 'add', '.')
  git(root, 'commit', '-q', '-m', 'a')
  git(root, 'push', '-q', 'origin', 'HEAD:develop')
  git(root, 'fetch', '-q', 'origin')
  return {
    root,
    commitOnOrigin(name) {
      writeFileSync(join(root, name), name)
      git(root, 'add', '.')
      git(root, 'commit', '-q', '-m', name)
      git(root, 'push', '-q', 'origin', 'HEAD:develop')
      return git(root, 'rev-parse', 'HEAD')
    },
  }
}

const config = testConfig(testConfig({
  t3Url: 'http://127.0.0.1:3773',
  registryPath: '/nonexistent',
  stateDir: '/nonexistent',
  port: 8974,
  default: { modelSelection: { instanceId: 'claudeAgent', model: 'm' }, runtimeMode: 'full-access', interactionMode: 'default', baseBranch: 'develop' },
  workGraph: false,
}))

/** A fake T3 that lists every thread it launched, plus any seeded one. */
function useT3(root: string, seeded: T3Shell['threads'] = []) {
  const listed = [...seeded]
  const { t3 } = fakeT3({
    shell: async () => ({ projects: [{ id: 'proj-1', workspaceRoot: root }], threads: listed }),
    launchThread: async (input) => {
      listed.push({ id: input.threadId, projectId: input.projectId, worktreePath: input.worktreePath ?? null })
      return { threadId: input.threadId }
    },
  })
  return { t3, listed }
}

function bridge(root: string, t3: T3Client, { skipExisting = false } = {}) {
  let n = 0
  const deps: StarterDeps = { t3, config, git: nodeGitRunner(), newId: () => `id-${++n}`, now: () => '2026-10-10T12:00:00.000Z', sleep: async () => {} }
  // The default launcher answers a click on a worktree with a live thread by returning that thread. `skipExisting` lets the launch reach the worktree step, as a thread that appears mid-launch does.
  const ledger = createLedger(openSnapshotStore(':memory:'))
  const launcher = skipExisting
    ? createLauncher({ ledger, newId: deps.newId, now: deps.now, shell: async () => new Map(), findExisting: async () => undefined })
    : createDefaultLauncher({ t3, now: deps.now, newId: deps.newId, ledger })
  const verifyOption = createVerifier({ ...deps, launcher }, 'verify')
  const feed = rowFeed({
    issues: [epicFacts(REPO, 219, { title: 'ALIVE epic: a picker row reads running only while', children: [{ ref: `${REPO}#220`, state: 'closed' }] })],
    now: () => new Date('2026-10-10T12:00:00.000Z'),
    projects: [{ dir: root, repo: REPO }],
  })
  return { verify: () => verifyOption(targetFor(feed, `epic:${REPO}#219`), {}) }
}

/** The first Verify, then what a settled thread leaves: the worktree detached, as it was on 2026-10-10. */
async function leftBehind(root: string, t3: T3Client, listed: T3Shell['threads']) {
  await bridge(root, t3).verify()
  const worktree = listed[0]?.worktreePath
  if (worktree == null) throw new Error('the first Verify listed no worktree')
  git(worktree, 'checkout', '-q', '--detach')
  listed.splice(0)
  return worktree
}

describe('a second Verify on an epic', () => {
  it('reuses a clean detached worktree and resets it to origin/develop', async () => {
    const { root, commitOnOrigin } = project()
    const { t3, listed } = useT3(root)
    const worktree = await leftBehind(root, t3, listed)
    const tip = commitOnOrigin('later.txt')

    await bridge(root, t3).verify()

    expect(listed).toHaveLength(1)
    expect(listed[0]?.worktreePath).toBe(worktree)
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(tip)
    expect(git(worktree, 'status', '--porcelain')).toBe('')
  }, 30_000)

  it('refuses naming the directory and changes nothing when the worktree has uncommitted changes', async () => {
    const { root, commitOnOrigin } = project()
    const { t3, listed } = useT3(root)
    const worktree = await leftBehind(root, t3, listed)
    writeFileSync(join(worktree, 'evidence.md'), 'unsaved')
    commitOnOrigin('later.txt')
    const head = git(worktree, 'rev-parse', 'HEAD')

    await expect(bridge(root, t3).verify()).rejects.toThrow(worktree)
    expect(listed).toHaveLength(0)
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(head)
    expect(existsSync(join(worktree, 'evidence.md'))).toBe(true)
  }, 30_000)

  it('refuses naming the directory and changes nothing when a live thread is bound to the worktree', async () => {
    const { root, commitOnOrigin } = project()
    const { t3, listed } = useT3(root)
    const worktree = await leftBehind(root, t3, listed)
    listed.push({ id: 'live-1', projectId: 'proj-1', worktreePath: worktree })
    commitOnOrigin('later.txt')
    const head = git(worktree, 'rev-parse', 'HEAD')

    await expect(bridge(root, t3, { skipExisting: true }).verify()).rejects.toThrow(worktree)
    expect(listed.map((t) => t.id)).toEqual(['live-1'])
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(head)
  }, 30_000)
})
