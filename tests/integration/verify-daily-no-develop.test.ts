import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createPorts, RunError, type Ports, type RunResult } from '../../src/ports/index.js'
import { installPorts } from '../helpers/install-ports.js'
import type { RegistryProject } from '../../src/config/registry.js'
import { runVerifyDaily } from '../../src/cli/commands/verify-daily-cli.js'
import { tmpDir } from '../helpers/tmp.js'

// docketship#4285: the real observer fetches `origin/develop` first. A registry repo whose remote has no `develop` branch has nothing to check, so the run
// prints one line and exits 0; a fetch that fails for another reason still exits 1. The ports are fakes: `git` answers `fetch` and `ls-remote` as `remote` says.

const registry: RegistryProject[] = [
  { name: 'master', dir: '/x/master', tracker: 'github acme/master' },
  { name: 'helper', dir: '/x/helper', tracker: 'github acme/draft-helper' },
]

interface Remote {
  /** What `git ls-remote --heads origin develop` does: prints these lines, or fails. */
  lsRemote: string | RunError
}

let previous: Ports
beforeEach(() => {
  previous = installPorts(createPorts())
})
afterEach(() => {
  installPorts(previous)
})

const fetchFailure = () => new RunError('Command failed: git -C /x/master fetch origin develop', { stdout: '', stderr: "fatal: couldn't find remote ref develop\n", code: 128 })

function fakeGit(remote: Remote): string[] {
  const calls: string[] = []
  const git = {
    run: async (args: readonly string[]): Promise<RunResult> => {
      calls.push(args.join(' '))
      if (args.includes('fetch')) throw fetchFailure()
      if (args.includes('ls-remote')) {
        if (remote.lsRemote instanceof RunError) throw remote.lsRemote
        return { stdout: remote.lsRemote, stderr: '' }
      }
      throw new Error(`unexpected git call: ${args.join(' ')}`)
    },
  }
  installPorts({ ...previous, git: git as unknown as Ports['git'] })
  return calls
}

function harness() {
  const out: string[] = []
  const err: string[] = []
  return { out, err, io: { out: (t: string) => out.push(t), err: (t: string) => err.push(t), registry, recordDir: tmpDir('verify-daily-no-develop-'), envFile: '/nonexistent/env' } }
}

describe('verify-daily on a registry repo with no develop branch (#4285)', () => {
  it('prints one line naming the missing branch and exits 0 for one repo', async () => {
    const calls = fakeGit({ lsRemote: '' })
    const { io, out, err } = harness()
    expect(await runVerifyDaily(['acme/master'], io)).toBe(0)
    expect(out.join('')).toBe('acme/master has no develop branch\n')
    expect(err.join('')).toBe('')
    expect(calls.some((c) => c.includes('worktree'))).toBe(false)
  })

  it('exits 0 on a registry-wide run where every repo lacks develop, one line each', async () => {
    fakeGit({ lsRemote: '' })
    const { io, out, err } = harness()
    expect(await runVerifyDaily([], io)).toBe(0)
    expect(out.join('')).toBe('acme/master has no develop branch\nacme/draft-helper has no develop branch\n')
    expect(err.join('')).toBe('')
  })

  it('still exits 1 when the fetch fails and the remote cannot be asked either', async () => {
    fakeGit({ lsRemote: new RunError('Command failed: git ls-remote', { stdout: '', stderr: 'fatal: unable to access origin\n', code: 128 }) })
    const { io, out, err } = harness()
    expect(await runVerifyDaily(['acme/master'], io)).toBe(1)
    expect(out.join('')).toBe('')
    expect(err.join('')).toContain('verify-daily could not drive acme/master')
  })

  it('still exits 1 when the fetch fails although the remote lists a develop branch', async () => {
    fakeGit({ lsRemote: 'abc1234\trefs/heads/develop\n' })
    const { io, out, err } = harness()
    expect(await runVerifyDaily(['acme/master'], io)).toBe(1)
    expect(out.join('')).toBe('')
    expect(err.join('')).toContain('verify-daily could not drive acme/master')
  })
})
