// docketship#5151: the agent's `check` wiring hands the batch runner the log directory, so a red batch check's output is kept on the machine that ran it.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createCheckRuns } from '../../packages/agent/src/check-runs.js'
import { batchLogName } from '../../src/core/batch-check-commands.js'
import type { DoneCheckIo } from '../../src/done-check/done-check.js'

const SHA = 'b'.repeat(40)
let scratch = ''
afterEach(() => rmSync(scratch, { recursive: true, force: true }))

describe('createCheckRuns runBatch', () => {
  it('writes the output of a red batch check under batchLogDir', async () => {
    scratch = mkdtempSync(path.join(tmpdir(), 'check-runs-log-'))
    const dir = path.join(scratch, 'wt')
    mkdirSync(path.join(dir, '.github'), { recursive: true })
    writeFileSync(path.join(dir, '.github', 'docketship.yml'), 'merge_batch:\n  max: 4\nchecks:\n  batch:\n    - batch/test\n')
    const io = {
      gh: { run: async () => ({ stdout: '{}', stderr: '' }) },
      checkout: async () => {
        throw new Error('a batch check reads a pushed sha')
      },
      checkoutAt: async () => ({ dir, cleanup: async () => undefined }),
      exec: async (_command: string, opts: { onLine?: (line: string) => void }) => {
        for (const line of [' FAIL  tests/unit/a.test.ts > a', 'more output', 'last line']) opts.onLine?.(line)
        return { code: 1, output: 'last line' }
      },
      nodeBinDir: () => null,
      pathExists: () => false,
      out: () => undefined,
      err: () => undefined,
    } as unknown as DoneCheckIo
    const logDir = path.join(scratch, 'state', 'batch-logs')
    const runs = createCheckRuns({ projects: () => [], execute: async () => ({ code: 0, outcome: null }), io: () => io, now: () => new Date(0), batchLogDir: logDir })
    if (runs.runBatch === undefined) throw new Error('createCheckRuns has no runBatch')
    const run = await runs.runBatch({ repo: 'acme/app', sha: SHA, repoDir: dir })
    expect(run.passed).toBe(false)
    const file = path.join(logDir, batchLogName('batch/test', SHA))
    expect(existsSync(file)).toBe(true)
    expect(readFileSync(file, 'utf8')).toBe(' FAIL  tests/unit/a.test.ts > a\nmore output\nlast line\n')
  })
})
