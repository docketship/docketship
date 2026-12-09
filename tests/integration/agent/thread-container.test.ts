// docketship#4108 at the agent boundary: a hub `launch` with `sandbox: 'container'` starts one labelled container on this machine after the worktree is prepared,
// and a `stop-wakes` (the settle cleanup) removes the thread's containers by id. docketship#4220: the container publishes a per-thread host port range, and a hand `settle`,
// `delete` or `retire` removes the container too. Docker is a scripted fake; git runs in a temp dir; T3 is a fake client.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentLinkThread, HubToAgentMessage } from '@docketship/contracts'
import { describe, expect, it } from 'vitest'
import { createT3Commands, type T3CommandClient } from '../../../packages/agent/src/index.js'
import { THREAD_CONTAINER_LABEL, threadPortRange, type DockerRunner } from '../../../src/core/thread-container.js'
import { nodeGitRunner } from '../../../src/producer/common/git.js'
import { RunError } from '../../../src/ports/types.js'
import { git } from '../../helpers/git-fixture.js'
import { realTmpDir } from '../../helpers/tmp.js'
import { fakeClient } from './agent-fixture.js'

const NOW = '2026-11-25T12:00:00.000Z'
const REPO = 'acme/app'
const SUBJECT = 'story:acme/app#7'
const THREAD_ID = `dk.${Buffer.from(SUBJECT).toString('base64url')}.0001`

type Launch = Extract<HubToAgentMessage, { kind: 'launch' }>
const launchOf = (rest: Partial<Launch> = {}): Launch =>
  ({
    v: 1, kind: 'launch', requestId: 'req-1', threadId: THREAD_ID, title: 'Story 7', brief: 'do story 7', modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' },
    worktree: { strategy: 'new', baseBranch: 'main', branch: 'story/7-story-7', prepare: { repo: REPO, id: '7', title: 'Story 7', branchPrefix: 'story' } },
    launch: { subjectKey: SUBJECT, kind: 'start' },
    ...rest,
  }) as Launch

/** A scripted docker engine: `engine` holds each thread's container ids; `run` starts `cafe0123beef`, then `cafe0123beef1`... and publishes each `-p host:container` flag. A host port in `used` fails the run as docker does. */
function fakeDocker(engine: Record<string, string[]> = {}, failRun = false, used = new Set<number>()) {
  const calls: string[][] = []
  const published = new Map<string, number[]>()
  let started = 0
  const docker: DockerRunner = {
    async run(args) {
      calls.push([...args])
      if (args[0] === 'ps') {
        const thread = (args[args.indexOf('--filter') + 1] ?? '').replace(`label=${THREAD_CONTAINER_LABEL}=`, '')
        return { stdout: (engine[thread] ?? []).map((id) => `${id}\n`).join(''), stderr: '' }
      }
      if (args[0] === 'run') {
        if (failRun) throw new RunError('Cannot connect to the Docker daemon', { code: 1 })
        const hostPorts = args.flatMap((a, i) => (args[i - 1] === '-p' ? [Number(a.split(':')[0])] : []))
        const taken = hostPorts.find((p) => used.has(p))
        if (taken !== undefined) throw new RunError(`Bind for 0.0.0.0:${taken} failed: port is already allocated`, { code: 125 })
        const label = args[args.indexOf('--label') + 1] ?? ''
        const thread = label.replace(`${THREAD_CONTAINER_LABEL}=`, '')
        const id = started === 0 ? 'cafe0123beef' : `cafe0123beef${started}`
        started += 1
        for (const p of hostPorts) used.add(p)
        published.set(id, hostPorts)
        engine[thread] = [...(engine[thread] ?? []), id]
        return { stdout: `${id}\n`, stderr: '' }
      }
      if (args[0] === 'port') return { stdout: (published.get(args[1] ?? '') ?? []).map((p) => `${p}/tcp -> 0.0.0.0:${p}\n`).join(''), stderr: '' }
      if (args[0] === 'rm') {
        const id = args[args.length - 1] ?? ''
        for (const key of Object.keys(engine)) engine[key] = (engine[key] ?? []).filter((c) => c !== id)
        for (const p of published.get(id) ?? []) used.delete(p)
        published.delete(id)
        return { stdout: `${id}\n`, stderr: '' }
      }
      throw new Error(`unexpected docker call: ${args.join(' ')}`)
    },
  }
  return { docker, calls, engine }
}

function launching(docker: DockerRunner | undefined) {
  const checkout = realTmpDir('agent-sandbox-checkout-')
  const stateDir = realTmpDir('agent-sandbox-state-')
  git(checkout, 'init', '-q', '-b', 'main')
  writeFileSync(join(checkout, 'README.md'), 'hello\n')
  git(checkout, 'add', '.')
  git(checkout, 'commit', '-q', '-m', 'seed')
  const { client: base, calls } = fakeClient('thr-from-t3')
  const client = { ...base, shell: async () => ({ projects: [{ id: 'proj-local', workspaceRoot: checkout }], threads: [] }) } as unknown as T3CommandClient
  const commands = createT3Commands({
    client,
    newId: () => 'generated-id',
    openThread: async () => {},
    environmentId: () => null,
    worktrees: { git: nodeGitRunner(), checkoutFor: (repo) => (repo === REPO ? checkout : undefined), stateDir, now: () => NOW },
    ...(docker === undefined ? {} : { docker }),
  } as Parameters<typeof createT3Commands>[0])
  return { commands, calls }
}

describe('docketship#4108: the agent’s launch handler with sandbox: container', () => {
  it('starts one labelled container that mounts the new worktree, and ends the brief with its Sandbox line', async () => {
    const { docker, calls: dockerCalls } = fakeDocker()
    const t = launching(docker)
    await t.commands.run(launchOf({ sandbox: 'container' }), new Map())
    const launched = t.calls.launch[0] as { worktreePath?: string; text?: string }
    const dir = launched.worktreePath ?? ''
    const run = dockerCalls.find((c) => c[0] === 'run') ?? []
    expect(run).toEqual(expect.arrayContaining(['-d', '--label', `${THREAD_CONTAINER_LABEL}=${THREAD_ID}`, '-v', `${dir}:${dir}`, '-w', dir]))
    expect(launched.text?.startsWith('do story 7')).toBe(true)
    expect(launched.text).toContain(`docker exec -w ${dir} cafe0123beef`)
  })

  it('a launch with no sandbox makes no docker call', async () => {
    const { docker, calls: dockerCalls } = fakeDocker()
    const t = launching(docker)
    await t.commands.run(launchOf(), new Map())
    expect(dockerCalls).toEqual([])
    expect((t.calls.launch[0] as { text?: string }).text).toBe('do story 7')
  })

  it('an agent with no docker runner refuses a sandbox launch and launches no thread', async () => {
    const t = launching(undefined)
    await expect(t.commands.run(launchOf({ sandbox: 'container' }), new Map())).rejects.toMatchObject({ code: 'invalid' })
    expect(t.calls.launch).toEqual([])
  })

  it('a container that does not start fails the launch with docker’s message and launches no thread', async () => {
    const { docker } = fakeDocker({}, true)
    const t = launching(docker)
    await expect(t.commands.run(launchOf({ sandbox: 'container' }), new Map())).rejects.toThrow(/Docker daemon/)
    expect(t.calls.launch).toEqual([])
  })
})

describe('docketship#4220: a thread container publishes the thread’s port range', () => {
  const publishedBy = (calls: string[][]): number[] => (calls.find((c) => c[0] === 'run') ?? []).flatMap((a, i, all) => (all[i - 1] === '-p' ? [Number(a.split(':')[0])] : []))

  it('publishes 10 consecutive host ports from the thread’s range to the same container ports, and the brief names them', async () => {
    const { docker, calls: dockerCalls } = fakeDocker()
    const t = launching(docker)
    await t.commands.run(launchOf({ sandbox: 'container' }), new Map())
    const range = threadPortRange(THREAD_ID)
    const run = dockerCalls.find((c) => c[0] === 'run') ?? []
    expect(publishedBy(dockerCalls)).toEqual(Array.from({ length: 10 }, (_, i) => range.first + i))
    expect(run).toContain(`${range.first}:${range.first}`)
    expect(run).toContain(`${range.last}:${range.last}`)
    expect((t.calls.launch[0] as { text?: string }).text).toContain(`ports ${range.first} to ${range.last}`)
  })

  it('a Retry of the launch starts no second container and names the same ports', async () => {
    const { docker, calls: dockerCalls } = fakeDocker()
    const t = launching(docker)
    await t.commands.run(launchOf({ sandbox: 'container' }), new Map())
    await t.commands.run(launchOf({ sandbox: 'container', requestId: 'req-2' }), new Map())
    expect(dockerCalls.filter((c) => c[0] === 'run')).toHaveLength(1)
    const texts = t.calls.launch.map((l) => (l as { text?: string }).text ?? '')
    const line = (text: string) => text.split('\n').find((l) => l.includes('ports ')) ?? ''
    expect(line(texts[1] ?? '')).not.toBe('')
    expect(line(texts[1] ?? '')).toBe(line(texts[0] ?? ''))
  })

  it('a range another container already holds moves the thread to the next range', async () => {
    const first = threadPortRange(THREAD_ID)
    const { docker, calls: dockerCalls } = fakeDocker({}, false, new Set([first.first + 3]))
    const t = launching(docker)
    await t.commands.run(launchOf({ sandbox: 'container' }), new Map())
    const next = threadPortRange(THREAD_ID, 1)
    expect(next.first).not.toBe(first.first)
    const runs = dockerCalls.filter((c) => c[0] === 'run')
    expect(runs).toHaveLength(2)
    expect(publishedBy([runs[1] ?? []])).toEqual(Array.from({ length: 10 }, (_, i) => next.first + i))
    expect((t.calls.launch[0] as { text?: string }).text).toContain(`ports ${next.first} to ${next.last}`)
  })
})

const held = (threadId: string): AgentLinkThread =>
  ({
    threadId, title: 't', projectId: 'p', createdAt: NOW, updatedAt: NOW, settledAt: null, archivedAt: null, deletedAt: null, branch: null, worktreePath: null, parentThreadId: null,
    runs: [], messages: [], openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null, pullRequests: [],
  }) as unknown as AgentLinkThread

describe('docketship#4108: the settle cleanup (stop-wakes) removes the thread’s containers', () => {
  const stop = (docker: DockerRunner | undefined, known: Map<string, AgentLinkThread>) =>
    createT3Commands({ client: {} as T3CommandClient, newId: () => 'g', openThread: async () => {}, environmentId: () => null, ...(docker === undefined ? {} : { docker }) } as Parameters<typeof createT3Commands>[0]).run(
      { v: 1, kind: 'stop-wakes', requestId: 'r', threadId: 'thr' },
      known,
    )

  it('removes this thread’s container by id with its volumes and leaves another thread’s alone', async () => {
    const { docker, calls, engine } = fakeDocker({ thr: ['c1'], other: ['c9'] })
    const result = await stop(docker, new Map([['thr', held('thr')]]))
    expect(calls.filter((c) => c[0] === 'rm')).toEqual([['rm', '-fv', 'c1']])
    expect(result.notes).toContain('removed container c1')
    expect(engine.other).toEqual(['c9'])
  })

  it('a second settle removes nothing and does not fail', async () => {
    const { docker, calls } = fakeDocker({ thr: ['c1'] })
    const known = new Map([['thr', held('thr')]])
    await stop(docker, known)
    const before = calls.length
    const second = await stop(docker, known)
    expect(calls.slice(before).some((c) => c[0] === 'rm')).toBe(false)
    expect(second.notes ?? []).toEqual([])
  })

  it('a stop that names a PR ended a wait, not the thread, so the container stays', async () => {
    const { docker, calls } = fakeDocker({ thr: ['c1'] })
    const commands = createT3Commands({ client: {} as T3CommandClient, newId: () => 'g', openThread: async () => {}, environmentId: () => null, docker } as Parameters<typeof createT3Commands>[0])
    await commands.run({ v: 1, kind: 'stop-wakes', requestId: 'r', threadId: 'thr', pr: { repo: 'acme/app', number: 9 } }, new Map([['thr', held('thr')]]))
    expect(calls).toEqual([])
  })

  it('an agent with no docker runner makes no docker call', async () => {
    const result = await stop(undefined, new Map([['thr', held('thr')]]))
    expect(result.notes ?? []).toEqual([])
  })
})

describe('docketship#4220: a thread the owner settles, deletes or retires by hand loses its container', () => {
  const rig = (docker: DockerRunner | undefined) => {
    const { client } = fakeClient('thr-from-t3')
    return createT3Commands({ client: client as unknown as T3CommandClient, newId: () => 'g', openThread: async () => {}, environmentId: () => null, ...(docker === undefined ? {} : { docker }) } as Parameters<typeof createT3Commands>[0])
  }
  const gone = (threadId: string): AgentLinkThread => ({ ...held(threadId), missingWorktree: { path: '/nonexistent-root-zzz/wt', checkedOutAt: null } }) as AgentLinkThread

  it('delete removes the thread’s container by id and leaves another thread’s alone; a second delete removes nothing and does not fail', async () => {
    const { docker, calls, engine } = fakeDocker({ thr: ['c1'], other: ['c9'] })
    const commands = rig(docker)
    const known = new Map([['thr', held('thr')]])
    const first = await commands.run({ v: 1, kind: 'delete', requestId: 'r1', threadId: 'thr' }, known)
    expect(calls.filter((c) => c[0] === 'rm')).toEqual([['rm', '-fv', 'c1']])
    expect(first.notes).toContain('removed container c1')
    expect(engine.other).toEqual(['c9'])
    const before = calls.length
    const second = await commands.run({ v: 1, kind: 'delete', requestId: 'r2', threadId: 'thr' }, known)
    expect(calls.slice(before).some((c) => c[0] === 'rm')).toBe(false)
    expect(second.notes ?? []).toEqual([])
  })

  it('retire removes the thread’s container by id; a second retire removes nothing and does not fail', async () => {
    const { docker, calls } = fakeDocker({ thr: ['c1'] })
    const commands = rig(docker)
    const known = new Map([['thr', gone('thr')]])
    const first = await commands.run({ v: 1, kind: 'retire', requestId: 'r1', threadId: 'thr', candidates: [] }, known)
    expect(calls.filter((c) => c[0] === 'rm')).toEqual([['rm', '-fv', 'c1']])
    expect(first.notes).toContain('removed container c1')
    expect(first.dismiss).toEqual([])
    const before = calls.length
    const second = await commands.run({ v: 1, kind: 'retire', requestId: 'r2', threadId: 'thr', candidates: [] }, known)
    expect(calls.slice(before).some((c) => c[0] === 'rm')).toBe(false)
    expect(second.notes ?? []).toEqual([])
  })

  it('settle removes the thread’s container by id; a second settle removes nothing and does not fail', async () => {
    const { docker, calls } = fakeDocker({ thr: ['c1'] })
    const commands = rig(docker)
    const known = new Map([['thr', held('thr')]])
    const first = await commands.run({ v: 1, kind: 'settle', requestId: 'r1', threadId: 'thr' }, known)
    expect(calls.filter((c) => c[0] === 'rm')).toEqual([['rm', '-fv', 'c1']])
    expect(first.notes).toContain('removed container c1')
    const before = calls.length
    const second = await commands.run({ v: 1, kind: 'settle', requestId: 'r2', threadId: 'thr' }, known)
    expect(calls.slice(before).some((c) => c[0] === 'rm')).toBe(false)
    expect(second.notes ?? []).toEqual([])
  })

  it('a delete T3 refuses leaves the container running', async () => {
    const { docker, calls } = fakeDocker({ thr: ['c1'] })
    const { client } = fakeClient('x')
    const failing = { ...client, deleteThread: async () => { throw new Error('T3 said no') } } as unknown as T3CommandClient
    const commands = createT3Commands({ client: failing, newId: () => 'g', openThread: async () => {}, environmentId: () => null, docker } as Parameters<typeof createT3Commands>[0])
    await expect(commands.run({ v: 1, kind: 'delete', requestId: 'r', threadId: 'thr' }, new Map([['thr', held('thr')]]))).rejects.toThrow(/T3 said no/)
    expect(calls).toEqual([])
  })

  it('an agent with no docker runner deletes, retires and settles with no docker call', async () => {
    const commands = rig(undefined)
    const results = [
      await commands.run({ v: 1, kind: 'delete', requestId: 'r', threadId: 'thr' }, new Map([['thr', held('thr')]])),
      await commands.run({ v: 1, kind: 'retire', requestId: 'r', threadId: 'thr', candidates: [] }, new Map([['thr', gone('thr')]])),
      await commands.run({ v: 1, kind: 'settle', requestId: 'r', threadId: 'thr' }, new Map([['thr', held('thr')]])),
    ]
    for (const result of results) expect(result.notes ?? []).toEqual([])
  })
})
