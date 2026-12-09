// docketship#4089: the agent's `verify` command runs a repo's verify command in the worktree that holds a thread's branch and answers its exit code and the last 40 lines of output.
// Git and the shell are real, in temp dirs; T3 is a fake client. The output is a bounded tail, so a command that prints 6 MB leaves the reply small.
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { HubToAgentMessage } from '@docketship/contracts'
import { describe, expect, it } from 'vitest'
import { CommandError, createT3Commands } from '../../../packages/agent/src/index.js'
import { createVerifyRuns } from '../../../packages/agent/src/verify-runs.js'
import { nodeGitRunner } from '../../../src/producer/common/git.js'
import { git } from '../../helpers/git-fixture.js'
import { realTmpDir } from '../../helpers/tmp.js'
import { fakeClient } from './agent-fixture.js'

const REPO = 'acme/app'
const BRANCH = 'story/9-verify'

type Verify = Extract<HubToAgentMessage, { kind: 'verify' }>
const verifyOf = (extra: Partial<Verify> = {}): Verify => ({ v: 1, kind: 'verify', requestId: 'req-verify', repo: REPO, branch: BRANCH, cmd: 'true', timeoutMs: 60_000, ...extra }) as Verify

function setup(options: { checkout?: boolean; verify?: boolean } = {}) {
  const checkout = realTmpDir('verify-checkout-')
  git(checkout, 'init', '-q', '-b', 'main')
  writeFileSync(join(checkout, 'README.md'), 'hello\n')
  git(checkout, 'add', '.')
  git(checkout, 'commit', '-q', '-m', 'seed')
  const worktree = join(checkout, '.worktrees', '9-verify')
  git(checkout, 'worktree', 'add', '-q', '-b', BRANCH, worktree)
  const { client } = fakeClient('thr')
  const commands = createT3Commands({
    client, newId: () => 'id', openThread: async () => {}, environmentId: () => null,
    worktrees: { git: nodeGitRunner(), checkoutFor: (repo: string) => (options.checkout === false || repo !== REPO ? undefined : checkout), stateDir: realTmpDir('verify-state-'), now: () => '2026-11-25T12:00:00.000Z' },
    ...(options.verify === false ? {} : { verify: createVerifyRuns() }),
  } as unknown as Parameters<typeof createT3Commands>[0])
  return { checkout, worktree, commands, known: new Map<string, never>(), head: () => git(worktree, 'rev-parse', 'HEAD') }
}

describe('docketship#4089: the verify command', () => {
  it('names its kind in the hello so the hub sends it only to an agent that serves it', () => {
    expect(setup().commands.kinds).toContain('verify')
    expect(setup({ verify: false }).commands.kinds).not.toContain('verify')
  })

  it('runs the command in the worktree that holds the branch and reports exit 0 with the head sha', async () => {
    const t = setup()
    const result = await t.commands.run(verifyOf({ cmd: 'pwd' }), t.known)
    expect(result.verify).toMatchObject({ sha: t.head(), code: 0, timedOut: false, cutLines: 0 })
    expect(result.verify?.tail.trim()).toBe(t.worktree)
  })

  it('reports a non-zero exit with the output it printed on either stream', async () => {
    const t = setup()
    const result = await t.commands.run(verifyOf({ cmd: 'echo out; echo err >&2; exit 3' }), t.known)
    expect(result.verify).toMatchObject({ sha: t.head(), code: 3, timedOut: false })
    expect(result.verify?.tail).toContain('out')
    expect(result.verify?.tail).toContain('err')
  })

  it('keeps the last 40 lines of a command that prints 6 MB, so the reply stays small', async () => {
    const t = setup()
    const total = 600_000
    const cmd = `node -e "let s='';for(let i=1;i<=${total};i++){s+='line '+i+'\\n';if(s.length>65536){process.stdout.write(s);s=''}}process.stdout.write(s);process.exitCode=1"`
    const result = await t.commands.run(verifyOf({ cmd }), t.known)
    expect(result.verify?.code).toBe(1)
    expect(result.verify?.tail.split('\n').filter((l) => l !== '')).toEqual(Array.from({ length: 40 }, (_, i) => `line ${total - 39 + i}`))
    expect(result.verify?.cutLines).toBe(total - 40)
    expect(JSON.stringify(result).length).toBeLessThan(2_000)
  })

  // docketship#4239: the tail was stdout + stderr cut to its last 40 lines, so 40 or more stderr lines pushed out every stdout line, the test count line included.
  it('keeps the stdout count line when the command also prints 60 stderr lines', async () => {
    const t = setup()
    const cmd = `echo 'Tests  129 passed (129)'; i=1; while [ $i -le 60 ]; do echo "install log $i" >&2; i=$((i+1)); done; exit 1`
    const result = await t.commands.run(verifyOf({ cmd }), t.known)
    expect(result.verify?.code).toBe(1)
    expect(result.verify?.tail).toContain('Tests  129 passed (129)')
    expect(result.verify?.tail).toContain('install log 60')
    expect(result.verify?.tail.split('\n').filter((l) => l !== '').length).toBeLessThanOrEqual(40)
    expect(result.verify?.cutLines).toBeGreaterThan(0)
  })

  it('answers sameHead without running when the head is the previous attempt\'s', async () => {
    const t = setup()
    const marker = join(t.worktree, 'ran.txt')
    const result = await t.commands.run(verifyOf({ cmd: `touch ${marker}`, previousSha: t.head() }), t.known)
    expect(result.verify).toMatchObject({ sha: t.head(), sameHead: true, code: null })
    expect(existsSync(marker)).toBe(false)
    const moved = await t.commands.run(verifyOf({ cmd: `touch ${marker}`, previousSha: 'a'.repeat(40) }), t.known)
    expect(moved.verify).toMatchObject({ code: 0 })
    expect(existsSync(marker)).toBe(true)
  })

  it('reports a timeout with no exit code', async () => {
    const t = setup()
    const result = await t.commands.run(verifyOf({ cmd: 'sleep 30', timeoutMs: 300 }), t.known)
    expect(result.verify).toMatchObject({ code: null, timedOut: true })
  })

  it('fails not-found when no worktree holds the branch, and when the registry names no checkout', async () => {
    const t = setup()
    await expect(t.commands.run(verifyOf({ branch: 'story/none' }), t.known)).rejects.toMatchObject({ code: 'not-found' })
    await expect(setup({ checkout: false }).commands.run(verifyOf(), new Map())).rejects.toMatchObject({ code: 'not-found' })
  })

  it('fails invalid on an agent with no verify runner', async () => {
    const t = setup({ verify: false })
    await expect(t.commands.run(verifyOf(), t.known)).rejects.toBeInstanceOf(CommandError)
    await expect(t.commands.run(verifyOf(), t.known)).rejects.toMatchObject({ code: 'invalid' })
  })
})
