import { describe, expect, it } from 'vitest'
import { RunError, type RunResult } from '../../../src/ports/types.js'
import { createThreadContainer, removeThreadContainers, sandboxApplies, sandboxBriefNote, sandboxOf, THREAD_CONTAINER_LABEL, threadPortRange, type DockerRunner } from '../../../src/core/thread-container.js'

/** A scripted `docker`: every call is recorded; `containers` is the engine's labelled containers by thread id. */
function fakeDocker(containers: Record<string, string[]> = {}, failRemove: ReadonlySet<string> = new Set()) {
  const calls: string[][] = []
  const docker: DockerRunner = {
    async run(args): Promise<RunResult> {
      calls.push([...args])
      if (args[0] === 'ps') {
        const label = args[args.indexOf('--filter') + 1] ?? ''
        const thread = label.replace(`label=${THREAD_CONTAINER_LABEL}=`, '')
        return { stdout: (containers[thread] ?? []).map((id) => `${id}\n`).join(''), stderr: '' }
      }
      if (args[0] === 'run') return { stdout: 'abc123def456\n', stderr: '' }
      if (args[0] === 'port') return { stdout: Array.from({ length: 10 }, (_, i) => `${20010 + i}/tcp -> 0.0.0.0:${20010 + i}\n`).join(''), stderr: '' }
      if (args[0] === 'rm') {
        const id = args[args.length - 1] ?? ''
        if (failRemove.has(id)) throw new RunError('docker rm failed', { code: 1, stderr: 'boom' })
        for (const key of Object.keys(containers)) containers[key] = (containers[key] ?? []).filter((c) => c !== id)
        return { stdout: `${id}\n`, stderr: '' }
      }
      throw new Error(`unexpected docker call: ${args.join(' ')}`)
    },
  }
  return { docker, calls }
}

describe('sandboxOf (docketship#4108)', () => {
  it('reads container and falls back to none for anything else', () => {
    expect(sandboxOf('container')).toBe('container')
    expect(sandboxOf('none')).toBe('none')
    expect(sandboxOf(undefined)).toBe('none')
    expect(sandboxOf('vm')).toBe('none')
    expect(sandboxOf(null)).toBe('none')
  })
})

describe('sandboxApplies', () => {
  it('is true for start and fix launches only', () => {
    expect(['start', 'fix'].every(sandboxApplies)).toBe(true)
    expect(['answer', 'review', 'unblock', 'verify', 'define', 'repro', 'approve', 'cleanup', 'adopted'].some(sandboxApplies)).toBe(false)
  })
})

describe('createThreadContainer', () => {
  it('starts one labelled container that mounts the worktree at the same path, and returns its id', async () => {
    const { docker, calls } = fakeDocker()
    const { id, ports } = await createThreadContainer(docker, { threadId: 't-1', worktreeDir: '/work/tree' })
    expect(id).toBe('abc123def456')
    expect(ports).toEqual(threadPortRange('t-1'))
    const run = calls.find((c) => c[0] === 'run') ?? []
    expect(run).toEqual(expect.arrayContaining(['-d', '--label', `${THREAD_CONTAINER_LABEL}=t-1`, '-v', '/work/tree:/work/tree', '-w', '/work/tree']))
    expect(run).not.toContain('--rm')
  })

  it('reuses the thread’s existing container, so a repeated launch step starts no second one', async () => {
    const { docker, calls } = fakeDocker({ 't-1': ['existing1'] })
    const existing = await createThreadContainer(docker, { threadId: 't-1', worktreeDir: '/work/tree' })
    expect(existing).toEqual({ id: 'existing1', ports: { first: 20010, last: 20019 } })
    expect(calls.some((c) => c[0] === 'run')).toBe(false)
  })
})

describe('removeThreadContainers', () => {
  it('removes each of the thread’s containers by id with its volumes, and no other thread’s', async () => {
    const containers = { 't-1': ['c1', 'c2'], 't-2': ['other'] }
    const { docker, calls } = fakeDocker(containers)
    const notes = await removeThreadContainers(docker, 't-1')
    expect(calls.filter((c) => c[0] === 'rm')).toEqual([
      ['rm', '-fv', 'c1'],
      ['rm', '-fv', 'c2'],
    ])
    expect(notes).toEqual(['removed container c1', 'removed container c2'])
    expect(containers['t-2']).toEqual(['other'])
  })

  it('a second removal finds nothing, removes nothing and does not fail', async () => {
    const { docker, calls } = fakeDocker({ 't-1': ['c1'] })
    await removeThreadContainers(docker, 't-1')
    const before = calls.length
    expect(await removeThreadContainers(docker, 't-1')).toEqual([])
    expect(calls.slice(before).every((c) => c[0] === 'ps')).toBe(true)
  })

  it('names a failed removal in the notes and still removes the rest', async () => {
    const { docker, calls } = fakeDocker({ 't-1': ['bad', 'good'] }, new Set(['bad']))
    const notes = await removeThreadContainers(docker, 't-1')
    expect(notes).toEqual(['container bad not removed: docker rm failed', 'removed container good'])
    expect(calls.filter((c) => c[0] === 'rm')).toHaveLength(2)
  })

  it('names an unreadable engine in the notes instead of throwing', async () => {
    const docker: DockerRunner = {
      async run() {
        throw new RunError('Cannot connect to the Docker daemon', { code: 1 })
      },
    }
    expect(await removeThreadContainers(docker, 't-1')).toEqual(['containers not listed: Cannot connect to the Docker daemon'])
  })
})

describe('sandboxBriefNote', () => {
  it('names the container id and the exec form', () => {
    const note = sandboxBriefNote('abc123def456', '/work/tree', { first: 20010, last: 20019 })
    expect(note).toContain('abc123def456')
    expect(note).toContain('docker exec -w /work/tree abc123def456')
    expect(note).toContain('ports 20010 to 20019')
    expect(note).toContain('tailnet-url.sh 20010')
  })

  it('names no ports when the container’s ports are unknown', () => {
    expect(sandboxBriefNote('abc123def456', '/work/tree', null)).not.toContain('ports ')
  })
})

describe('threadPortRange (docketship#4220)', () => {
  it('gives a thread 10 consecutive ports inside 20000 to 23999, the same ones every call', () => {
    const range = threadPortRange('t-1')
    expect(range.last - range.first).toBe(9)
    expect(range.first).toBeGreaterThanOrEqual(20000)
    expect(range.last).toBeLessThanOrEqual(23999)
    expect(threadPortRange('t-1')).toEqual(range)
  })

  it('attempt n names the nth next range and wraps inside 20000 to 23999', () => {
    const base = threadPortRange('t-1')
    expect(threadPortRange('t-1', 1).first).toBe(base.first + 10 > 23990 ? 20000 : base.first + 10)
    for (let attempt = 0; attempt < 800; attempt++) {
      const r = threadPortRange('t-2', attempt)
      expect(r.first).toBeGreaterThanOrEqual(20000)
      expect(r.last).toBeLessThanOrEqual(23999)
    }
  })

  it('spreads thread ids over the ranges', () => {
    const firsts = new Set(Array.from({ length: 50 }, (_, i) => threadPortRange(`dk.thread.${i}`).first))
    expect(firsts.size).toBeGreaterThan(30)
  })
})
