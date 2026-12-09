// docketship#5577: an agent started with `--harness claude-code` serves the hub's `check`, `verify`, `worktree-dirty`, `worktrees-dirty`, `worktree-clear`, `journey-run` and `machine` commands with no T3.
// The agent runs through `agentCli` against a fake hub over a real WebSocket. Git and the shell are real, in temp dirs; the `claude` process runner is a fake that records its spawns;
// no T3 server, T3 token or T3 database exists. Each reply is compared with the reply the T3 path gives for the same command.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentToHubMessage, HubToAgentMessage } from '@docketship/contracts'
import { afterEach, describe, expect, it } from 'vitest'
import { agentCli, type AgentCliDeps } from '../../../packages/agent/src/cli.js'
import { createClaudeCodeAgent } from '../../../packages/agent/src/claude-live.js'
import { createT3Commands, type CheckRuns } from '../../../packages/agent/src/index.js'
import { realT3 } from '../../../packages/agent/src/t3-live.js'
import { createVerifyRuns } from '../../../packages/agent/src/verify-runs.js'
import type { ClaudeProcessRunner } from '../../../src/harness/claude-code/index.js'
import { nodeGitRunner } from '../../../src/producer/common/git.js'
import { testConfig } from '../../helpers/config.js'
import { git } from '../../helpers/git-fixture.js'
import { realTmpDir } from '../../helpers/tmp.js'
import { fakeClient } from './agent-fixture.js'
import { startFakeHub } from './fake-hub.js'

const REPO = 'acme/app'
const BRANCH = 'story/9-claude'
const SHA = 'd'.repeat(40)

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** A checkout of `acme/app` with a worktree on `BRANCH`, and a done-check runner that reports one passing run. */
function machine() {
  const checkout = realTmpDir('claude-checkout-')
  git(checkout, 'init', '-q', '-b', 'main')
  writeFileSync(join(checkout, 'README.md'), 'hello\n')
  git(checkout, 'add', '.')
  git(checkout, 'commit', '-q', '-m', 'seed')
  const worktree = join(checkout, '.worktrees', '9-claude')
  git(checkout, 'worktree', 'add', '-q', '-b', BRANCH, worktree)
  const checkoutFor = (repo: string): string | undefined => (repo === REPO ? checkout : undefined)
  const checks: CheckRuns = {
    checkoutFor,
    run: async () => ({ code: 0, outcome: { sha: SHA, results: [], nodeNote: '', comment: 'all green', closingIssueNumbers: [9] } }),
  }
  const stateDir = realTmpDir('claude-state-')
  return { checkout, worktree, checkoutFor, checks, stateDir }
}

/** The spawns the fake runner saw; the agent starts a `claude` process only for a session, and none of these commands starts one. */
function fakeRunner(): { runner: ClaudeProcessRunner; spawned: string[][] } {
  const spawned: string[][] = []
  return { runner: { spawn: (args) => (spawned.push([...args]), { done: new Promise(() => undefined), abort: () => undefined }) }, spawned }
}

async function startClaudeAgent(m: ReturnType<typeof machine>) {
  const hub = await startFakeHub()
  const { runner, spawned } = fakeRunner()
  let stop: () => void = () => undefined
  const stopped = new Promise<void>((resolve) => {
    stop = resolve
  })
  const kinds: string[] = []
  const deps: AgentCliDeps = {
    // No DOCKETSHIP_TOKEN: the T3 session token is absent, as on a machine with no T3.
    env: { DOCKETSHIP_HUB_TOKEN: 'hub-token' },
    hostname: () => 'claude-box',
    out: () => undefined,
    err: (line) => kinds.push(line),
    newId: () => 'gen',
    now: () => new Date('2026-12-08T12:00:00.000Z'),
    untilStopped: () => stopped,
    t3: async (hubUrl, options) => {
      kinds.push(`harness:${options?.harness}`)
      return createClaudeCodeAgent({ hub: hubUrl, config: testConfig({ stateDir: m.stateDir }), runner, checkoutFor: m.checkoutFor, checks: m.checks })
    },
    pollIntervalMs: 50,
  }
  const exit = agentCli(['run', '--hub', hub.url, '--harness', 'claude-code'], deps)
  cleanups.push(async () => {
    stop()
    await exit
    await hub.close()
  })
  await hub.waitFor((message) => message.kind === 'hello')
  let n = 0
  const ask = async (command: Record<string, unknown>): Promise<AgentToHubMessage> => {
    const requestId = `req-${(n += 1)}`
    hub.send({ v: 1, requestId, ...command } as HubToAgentMessage)
    return hub.waitFor((message) => message.kind === 'reply' && message.requestId === requestId)
  }
  return { hub, ask, spawned, notes: kinds }
}

/** The reply the T3 path gives for the same command, over the same checkout, worktree and runners. */
async function t3Reply(m: ReturnType<typeof machine>, command: Record<string, unknown>) {
  const { client } = fakeClient('thr')
  const commands = createT3Commands({
    client, newId: () => 'id', openThread: async () => {}, environmentId: () => null,
    checks: m.checks, verify: createVerifyRuns(),
    worktrees: { git: nodeGitRunner(), checkoutFor: m.checkoutFor, stateDir: m.stateDir, now: () => '2026-12-08T12:00:00.000Z' },
  })
  return commands.run({ v: 1, requestId: 'req-t3', ...command } as never, new Map())
}

describe('docketship#5577: the claude-code agent serves the hub commands without T3', () => {
  it('names the commands it serves in its hello', async () => {
    const m = machine()
    const { hub } = await startClaudeAgent(m)
    const hello = hub.received.find((message) => message.kind === 'hello')
    expect(hello).toMatchObject({ commandKinds: expect.arrayContaining(['answer', 'stop-wakes', 'check', 'check-abort', 'verify', 'worktree-dirty', 'worktrees-dirty', 'worktree-clear', 'machine']) })
  })

  it('answers a check command ok with the fields the T3 path returns', async () => {
    const m = machine()
    const command = { kind: 'check', check: 'done-check', repo: REPO, pr: 9, sha: SHA }
    const { ask } = await startClaudeAgent(m)
    const reply = await ask(command)
    expect(reply).toMatchObject({ kind: 'reply', ok: true, result: { check: { passed: true, code: 0, sha: SHA, description: '0 passed, 0 failed, 0 unrunnable of 0', comment: 'all green', closingIssueNumbers: [9] } } })
    expect(reply).toMatchObject({ result: await t3Reply(m, command) })
  })

  it('answers a verify command ok with the exit code, head sha and output tail the T3 path returns', async () => {
    const m = machine()
    const command = { kind: 'verify', repo: REPO, branch: BRANCH, cmd: 'echo verified', timeoutMs: 60_000 }
    const { ask } = await startClaudeAgent(m)
    const reply = await ask(command)
    expect(reply).toMatchObject({ kind: 'reply', ok: true, result: { verify: { sha: git(m.worktree, 'rev-parse', 'HEAD'), code: 0, timedOut: false, cutLines: 0 } } })
    expect(reply).toMatchObject({ result: await t3Reply(m, command) })
    expect(reply.kind === 'reply' && reply.ok ? reply.result.verify?.tail : '').toContain('verified')
  })

  it('answers worktree-dirty, worktrees-dirty and worktree-clear as the T3 path does', async () => {
    const m = machine()
    const { ask } = await startClaudeAgent(m)
    expect(await ask({ kind: 'worktree-dirty', repo: REPO, branch: BRANCH })).toMatchObject({ ok: true, result: { worktreeDirty: false } })
    writeFileSync(join(m.worktree, 'edit.txt'), 'uncommitted\n')
    const dirty = { kind: 'worktree-dirty', repo: REPO, branch: BRANCH }
    expect(await ask(dirty)).toMatchObject({ ok: true, result: { worktreeDirty: true } })
    expect(await ask(dirty)).toMatchObject({ result: await t3Reply(m, dirty) })
    const many = { kind: 'worktrees-dirty', repo: REPO, branches: [BRANCH, 'story/none'] }
    expect(await ask(many)).toMatchObject({ ok: true, result: { dirtyBranches: [BRANCH] } })
    expect(await ask(many)).toMatchObject({ result: await t3Reply(m, many) })
    const clear = { kind: 'worktree-clear', repo: REPO, id: '9', title: 'claude' }
    expect(await ask(clear)).toMatchObject({ ok: true, result: { worktreeClear: true } })
  })

  it('fails not-found, not invalid, for a repo with no checkout on this machine', async () => {
    const m = machine()
    const { ask } = await startClaudeAgent(m)
    expect(await ask({ kind: 'worktree-dirty', repo: 'other/repo', branch: BRANCH })).toMatchObject({ ok: false, error: { code: 'not-found' } })
    expect(await ask({ kind: 'verify', repo: 'other/repo', branch: BRANCH, cmd: 'true', timeoutMs: 1000 })).toMatchObject({ ok: false, error: { code: 'not-found' } })
  })

  it('answers a machine probe with T3 reported as down', async () => {
    const m = machine()
    const { ask } = await startClaudeAgent(m)
    expect(await ask({ kind: 'machine', op: 'probe' })).toMatchObject({ ok: true, result: { machine: { t3: 'error' } } })
  })

  it('still sends a session command to the harness: a message to a thread the agent does not hold fails not-found', async () => {
    const m = machine()
    const { ask } = await startClaudeAgent(m)
    expect(await ask({ kind: 'message', threadId: 'dk.none', text: 'hello' })).toMatchObject({ ok: false, error: { code: 'not-found' } })
  })

  it('starts no claude process to serve these commands, and reports its harness as claude-code', async () => {
    const m = machine()
    const { ask, spawned, notes } = await startClaudeAgent(m)
    await ask({ kind: 'worktree-dirty', repo: REPO, branch: BRANCH })
    expect(spawned).toEqual([])
    expect(notes).toContain('harness:claude-code')
  })

  it('wires the real agent for --harness claude-code with no DOCKETSHIP_TOKEN and no T3 running, and keeps the token check for the T3 harness', async () => {
    const claude = await realT3({}, 'http://hub.invalid', () => testConfig({ stateDir: realTmpDir('claude-real-state-') }), { harness: 'claude-code' })
    expect(claude.harness?.kind).toBe('claude-code')
    expect(claude.commands.kinds).toEqual(expect.arrayContaining(['check', 'verify', 'worktree-dirty', 'journey-run', 'machine']))
    await expect(realT3({}, 'http://hub.invalid', () => testConfig(), { harness: 't3' })).rejects.toThrow('DOCKETSHIP_TOKEN is not set')
  })
})
