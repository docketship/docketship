// docketship#1945: with no sandbox up, `sandbox status` exits 1, and `sandbox down` must exit 1 as well, so a script can tell a missing sandbox from a stopped one.
// Driven at the CLI main boundary (`sandboxMain`) with `--dir` on an empty state directory: no `sandbox.json`, so no sandbox is up.
import { describe, expect, it } from 'vitest'
import { sandboxMain } from '../../src/sandbox/sandbox-cli.js'
import { tmpDir } from '../helpers/tmp.js'

const run = async (args: string[]): Promise<{ code: number; out: string[]; err: string[] }> => {
  const out: string[] = []
  const err: string[] = []
  const code = await sandboxMain(args, { out: (l) => out.push(l), err: (l) => err.push(l), cliPath: 'unused-in-tests', env: {} as NodeJS.ProcessEnv })
  return { code, out, err }
}

describe('docketship sandbox down with no sandbox up (#1945)', () => {
  it('exits 1 and prints `no sandbox is up` to stderr, the code `sandbox status` exits with in the same state', async () => {
    const empty = tmpDir('sandbox-down-missing-')
    const status = await run(['status', '--dir', empty])
    expect(status.code).toBe(1)
    const down = await run(['down', '--dir', empty])
    expect({ code: down.code, err: down.err.join('\n') }).toEqual({ code: 1, err: expect.stringContaining('no sandbox is up') })
    expect(down.code).toBe(status.code)
  })
})
