import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { sweepDoneCheckFluxStacks } from '../../src/done-check/done-check-flux-sweep.js'
import { tmpDir } from '../helpers/tmp.js'

// docketship#4442: a done-check run killed before `flux-ctl down` leaves the API and web processes and the postgres container of its stack running,
// and `git worktree list` no longer names the scratch dir, so the worktree sweep never sees them. The stack sweep stops a stack whose scratch dir is gone.

/** A scratch dir named like done-check's, with its `wt` folder: `exists` creates it on disk, otherwise the path is one that no longer exists. */
function scratchWt(exists: boolean): string {
  const root = exists ? tmpDir('done-check-') : path.join(tmpDir('gone-'), 'done-check-Gone42')
  const wt = path.join(root, 'wt')
  if (exists) fs.mkdirSync(wt)
  return wt
}

function ps(rows: Array<{ pid: number; ppid?: number; pgid?: number; command: string }>): string {
  return rows.map((r) => `${String(r.pid).padStart(6)} ${String(r.ppid ?? 1).padStart(6)} ${String(r.pgid ?? r.pid).padStart(6)} ${r.command}`).join('\n') + '\n'
}

function harness(opts: { ps?: string; docker?: Array<{ id: string; label: string }>; dockerFails?: Error }) {
  const ran: string[][] = []
  const terminated: Array<{ pid: number; group: boolean }> = []
  const warnings: string[] = []
  const deps = {
    run: async (file: string, args: readonly string[]) => {
      ran.push([file, ...args])
      if (file === 'ps') return { stdout: opts.ps ?? '' }
      if (file === 'docker' && args[0] === 'ps') {
        if (opts.dockerFails !== undefined) throw opts.dockerFails
        return { stdout: (opts.docker ?? []).map((c) => `${c.id}\t${c.label}`).join('\n') + '\n' }
      }
      return { stdout: '' }
    },
    terminate: (pid: number, group: boolean) => void terminated.push({ pid, group }),
    pathExists: (p: string) => fs.existsSync(p),
    warn: (m: string) => void warnings.push(m),
  }
  return { deps, ran, terminated, warnings }
}

describe('sweepDoneCheckFluxStacks', () => {
  it('stops the processes and removes the container of a stack whose done-check scratch dir is gone', async () => {
    const gone = scratchWt(false)
    const { deps, ran, terminated } = harness({
      ps: ps([
        { pid: 15234, command: `${gone}/.venv/bin/python -m uvicorn app.main:app --port 8001` },
        { pid: 15240, ppid: 15234, pgid: 15234, command: `node ${gone}/apps/web/node_modules/.bin/vite` },
      ]),
      docker: [{ id: 'abc123', label: gone }],
    })
    const result = await sweepDoneCheckFluxStacks(deps)
    expect(terminated).toEqual([{ pid: 15234, group: true }, { pid: 15240, group: false }])
    expect(ran.filter((c) => c[0] === 'docker' && c[1] === 'rm')).toEqual([['docker', 'rm', '-fv', 'abc123']])
    expect(result).toEqual({ stoppedPids: [15234, 15240], removedContainers: ['abc123'] })
  })

  it('leaves a stack whose done-check scratch dir exists', async () => {
    const live = scratchWt(true)
    const { deps, ran, terminated } = harness({ ps: ps([{ pid: 777, command: `${live}/.venv/bin/python -m uvicorn app.main:app` }]), docker: [{ id: 'live01', label: live }] })
    const result = await sweepDoneCheckFluxStacks(deps)
    expect(terminated).toEqual([])
    expect(ran.filter((c) => c[0] === 'docker' && c[1] === 'rm')).toEqual([])
    expect(result).toEqual({ stoppedPids: [], removedContainers: [] })
  })

  it('leaves a flux stack that a thread started from its own worktree, even when that folder is gone', async () => {
    const own = '/work/flux/.worktrees/story-1-gone/'
    const { deps, ran, terminated } = harness({ ps: ps([{ pid: 888, command: `${own}.venv/bin/python -m uvicorn app.main:app` }]), docker: [{ id: 'own001', label: own }] })
    const result = await sweepDoneCheckFluxStacks(deps)
    expect(terminated).toEqual([])
    expect(ran.filter((c) => c[0] === 'docker' && c[1] === 'rm')).toEqual([])
    expect(result.removedContainers).toEqual([])
  })

  it('stops the gone stack and keeps the live one in the same pass', async () => {
    const gone = scratchWt(false)
    const live = scratchWt(true)
    const { deps, terminated } = harness({
      ps: ps([{ pid: 11, command: `${gone}/.venv/bin/python -m uvicorn a:b` }, { pid: 22, command: `${live}/.venv/bin/python -m uvicorn a:b` }]),
      docker: [{ id: 'dead01', label: gone }, { id: 'live01', label: live }],
    })
    const result = await sweepDoneCheckFluxStacks(deps)
    expect(terminated).toEqual([{ pid: 11, group: true }])
    expect(result.removedContainers).toEqual(['dead01'])
  })

  it('still stops the processes and warns when the docker listing fails', async () => {
    const gone = scratchWt(false)
    const { deps, terminated, warnings } = harness({ ps: ps([{ pid: 31, command: `${gone}/.venv/bin/python -m uvicorn a:b` }]), dockerFails: new Error('Cannot connect to the Docker daemon') })
    const result = await sweepDoneCheckFluxStacks(deps)
    expect(terminated).toEqual([{ pid: 31, group: true }])
    expect(result.removedContainers).toEqual([])
    expect(warnings.join('\n')).toContain('Cannot connect to the Docker daemon')
  })

  it('does not warn when the machine has no docker binary', async () => {
    const { deps, warnings } = harness({ dockerFails: Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' }) })
    await sweepDoneCheckFluxStacks(deps)
    expect(warnings).toEqual([])
  })

  it('warns and goes on when one container fails to remove', async () => {
    const goneA = scratchWt(false)
    const goneB = scratchWt(false)
    const { deps, warnings } = harness({ docker: [{ id: 'bad001', label: goneA }, { id: 'ok0002', label: goneB }] })
    const run = deps.run
    deps.run = async (file, args) => {
      if (file === 'docker' && args[0] === 'rm' && args.includes('bad001')) throw new Error('removal in progress')
      return run(file, args)
    }
    const result = await sweepDoneCheckFluxStacks(deps)
    expect(result.removedContainers).toEqual(['ok0002'])
    expect(warnings.join('\n')).toContain('bad001')
  })
})
