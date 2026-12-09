// docketship#5321: a prepared launch read T3's `GET /api/orchestration/shell` twice (once before the worktree, once under the project lock), and T3 took 7.6 s and 10.2 s for the two reads of one
// launch on a loaded machine. The agent takes the project id from the first read and reads again only when that read listed no project for the checkout. Git runs in a temp dir; T3 is a fake client.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { HubToAgentMessage } from '@docketship/contracts'
import { describe, expect, it } from 'vitest'
import { createT3Commands } from '../../../packages/agent/src/index.js'
import { nodeGitRunner } from '../../../src/producer/common/git.js'
import { git } from '../../helpers/git-fixture.js'
import { realTmpDir } from '../../helpers/tmp.js'
import { fakeClient } from './agent-fixture.js'

const NOW = '2026-12-03T12:00:00.000Z'
const REPO = 'acme/app'
type Launch = Extract<HubToAgentMessage, { kind: 'launch' }>
const askWhyLaunch: Launch = {
  v: 1, kind: 'launch', requestId: 'req-1', title: 'Ask why: merges', brief: 'why did merges drop', modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' },
  worktree: { strategy: 'new', baseBranch: 'main', branch: 'ask-why/abc', prepare: { repo: REPO, id: 'ask-why-abc', title: 'Ask why: merges', branchPrefix: 'ask-why' } },
} as Launch

function setup(listed: boolean) {
  const checkout = realTmpDir('agent-checkout-')
  const stateDir = realTmpDir('agent-state-')
  git(checkout, 'init', '-q', '-b', 'main')
  writeFileSync(join(checkout, 'README.md'), 'hello\n')
  git(checkout, 'add', '.')
  git(checkout, 'commit', '-q', '-m', 'seed')
  const { client: base, calls } = fakeClient('thr-from-t3')
  const created: Array<{ projectId: string; workspaceRoot: string }> = []
  let shellReads = 0
  const client = {
    ...base,
    shell: async () => {
      shellReads += 1
      return { projects: [...(listed ? [{ id: 'proj-local', workspaceRoot: checkout }] : []), ...created.map((c) => ({ id: c.projectId, workspaceRoot: c.workspaceRoot }))], threads: [] }
    },
    createProject: async (input: { projectId: string; workspaceRoot: string }) => {
      created.push({ projectId: input.projectId, workspaceRoot: input.workspaceRoot })
      return { id: input.projectId, workspaceRoot: input.workspaceRoot }
    },
  } as unknown as Parameters<typeof createT3Commands>[0]['client']
  const commands = createT3Commands({
    client, newId: (() => { let n = 0; return () => `generated-id-${++n}` })(), openThread: async () => {}, environmentId: () => null, warn: () => {},
    worktrees: { git: nodeGitRunner(), checkoutFor: (repo) => (repo === REPO ? checkout : undefined), stateDir, now: () => NOW },
  } as Parameters<typeof createT3Commands>[0])
  return { calls, commands, created, reads: () => shellReads, known: new Map() }
}

describe('docketship#5321: the shell reads of a prepared launch', () => {
  it('reads T3\'s shell once when the first read lists the checkout\'s project, and launches into that project', async () => {
    const t = setup(true)
    const result = await t.commands.run(askWhyLaunch, t.known)
    expect(result.threadId).toBe('thr-from-t3')
    expect(t.reads()).toBe(1)
    expect(t.calls.launch[0]).toMatchObject({ projectId: 'proj-local' })
    expect(t.created).toEqual([])
  })

  it('reads again under the project lock, and registers the project, when the first read listed none for the checkout', async () => {
    const t = setup(false)
    await t.commands.run(askWhyLaunch, t.known)
    expect(t.reads()).toBe(2)
    expect(t.created).toHaveLength(1)
    expect(t.calls.launch[0]).toMatchObject({ projectId: t.created[0]?.projectId })
  })
})
