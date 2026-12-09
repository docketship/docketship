// #1078: the shared FakeT3 serves the fixtures the nightly contract run records. This test runs the contract scenario
// (tests/contract/t3.contract.test.ts) against the FakeT3 built from the committed fixtures, so the contract assertions
// hold without a real T3 server. When the nightly run records a changed response, the workflow fails on the diff and
// this file is the first place the new shape has to be served.
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createStarter } from '../../src/launch/runners.js'
import { normalizeProject } from '../../src/config/project-path.js'
import { EXPECTED_PROTOCOL_VERSION } from '../../src/t3/client.js'
import { nodeGitRunner } from '../../src/launch/worktree.js'
import { replayT3FromFixtures } from '../helpers/fakes/fake-t3.js'
import { loadFixtures } from '../helpers/fakes/t3-fixtures.js'
import { testConfig } from '../helpers/config.js'
import { tmpDir } from '../helpers/tmp.js'
import { git } from '../helpers/git-fixture.js'

const fixtures = loadFixtures()

describe('the shared FakeT3 serves the recorded T3 contract fixtures (#1078)', () => {
  it('passes the contract scenario against the fixtures', async () => {
    const root = tmpDir('picker-contract-replay-')
    // Same repo setup as the contract test: prepareWorktree() in src/launch/worktree.ts needs an initialized repo
    // with a commit on HEAD to branch from.
    git(root, 'init')
    git(root, 'config', 'user.email', 'contract-test@example.com')
    git(root, 'config', 'user.name', 'Contract Test')
    writeFileSync(join(root, 'README.md'), '# contract test fixture\n')
    git(root, 'add', 'README.md')
    git(root, 'commit', '-m', 'initial commit')

    const fake = replayT3FromFixtures({ fixtures, tmpRoot: root })
    const t3 = fake.t3

    expect((await t3.environment()).orchestrationProtocolVersion).toBe(EXPECTED_PROTOCOL_VERSION)
    const projectId = randomUUID()
    await t3.createProject({ commandId: randomUUID(), projectId, title: 'picker contract', workspaceRoot: root, createdAt: new Date().toISOString() })
    expect((await t3.shell()).projects.map((p) => normalizeProject(p.workspaceRoot))).toContain(normalizeProject(root))

    const config = testConfig({
      t3Url: 'http://127.0.0.1:3799',
      prefsPath: join(root, 'p.json'),
      default: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-haiku-4-5-20251001' }, runtimeMode: 'approval-required', interactionMode: 'plan' },
      workGraph: false,
    })
    const start = createStarter({ t3, config, git: nodeGitRunner(), newId: randomUUID, now: () => new Date().toISOString() }, 'story')
    const { threadId } = await start({
      id: 'contract:E:E-1',
      project: root,
      rung: 'story',
      parentId: null,
      title: 'Contract thread',
      status: 'ready',
      // BRIEF-1 (#425): a row without an issue URL throws before launch, as in the contract test.
      url: 'https://github.com/docketship/docketship/issues/11',
      goal: 'the contract test thread exists',
      blockedBy: [],
    })
    await expect.poll(async () => (await t3.shell()).threads.some((t) => t.id === threadId), { timeout: 10_000 }).toBe(true)
    await t3.deleteThread({ commandId: randomUUID(), threadId })
    expect(fake.calls.length).toBeGreaterThan(0)
  })
})
