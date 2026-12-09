import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createStarter } from '../../src/launch/runners.js'
import { normalizeProject } from '../../src/config/project-path.js'
import { createT3Client, EXPECTED_PROTOCOL_VERSION } from '../../src/t3/client.js'
import { nodeGitRunner } from '../../src/launch/worktree.js'
import { recordT3 } from '../helpers/fakes/t3-fixtures.js'
import { testConfig } from '../helpers/config.js'
import { tmpDir } from '../helpers/tmp.js'
import { git } from '../helpers/git-fixture.js'

const url = process.env.T3_CONTRACT_URL
const token = process.env.T3_CONTRACT_TOKEN
const model = process.env.T3_CONTRACT_MODEL ?? 'claude-haiku-4-5-20251001'
// #1078: the nightly workflow sets T3_CONTRACT_RECORD to the fixture path, so the run writes every T3Client
// call T3 answered as the fixture the shared FakeT3 serves. A run without it (a manual contract run) records nothing.
const recordPath = process.env.T3_CONTRACT_RECORD

describe.skipIf(url === undefined || token === undefined)('T3 contract (protocol 2, claude-conductor (retired) picker-protocol-2.md)', () => {
  const raw = createT3Client({ baseUrl: url ?? '', token: token ?? '' })
  const recorder = recordPath === undefined ? undefined : recordT3(raw, recordPath, tmpdir())
  const t3 = recorder ?? raw

  afterAll(async () => {
    await recorder?.flush()
  })

  it('reports the expected protocol version', async () => {
    expect((await t3.environment()).orchestrationProtocolVersion).toBe(EXPECTED_PROTOCOL_VERSION)
  })

  it('creates a project, then starts an option as a new thread in it', async () => {
    const root = tmpDir('picker-contract-')
    // prepareWorktree() in src/launch/worktree.ts runs `git worktree add`, which needs
    // an initialized repo with a commit on HEAD to branch from.
    git(root, 'init')
    git(root, 'config', 'user.email', 'contract-test@example.com')
    git(root, 'config', 'user.name', 'Contract Test')
    writeFileSync(join(root, 'README.md'), '# contract test fixture\n')
    git(root, 'add', 'README.md')
    git(root, 'commit', '-m', 'initial commit')
    const projectId = randomUUID()
    await t3.createProject({ commandId: randomUUID(), projectId, title: 'picker contract', workspaceRoot: root, createdAt: new Date().toISOString() })
    expect((await t3.shell()).projects.map((p) => normalizeProject(p.workspaceRoot))).toContain(normalizeProject(root))

    const config = testConfig({
      t3Url: url ?? '',
      prefsPath: join(root, 'p.json'),
      default: { modelSelection: { instanceId: 'claudeAgent', model }, runtimeMode: 'approval-required', interactionMode: 'plan' },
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
      // BRIEF-1 (#425): a row without an issue URL throws before launch, so the contract option carries one.
      // The brief renders from local templates; the URL is never fetched here.
      url: 'https://github.com/docketship/docketship/issues/11',
      goal: 'the contract test thread exists',
      blockedBy: [],
    })

    try {
      await expect
        .poll(async () => (await t3.shell()).threads.some((t) => t.id === threadId), { timeout: 10_000 })
        .toBe(true)
    } finally {
      await t3.deleteThread({ commandId: randomUUID(), threadId })
    }
  })
})
