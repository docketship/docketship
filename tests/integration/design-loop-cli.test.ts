// docketship#2760: `docketship design loop` through the real CLI entry. A loop run edits the checkout's source, so this file covers only the argument paths; the keep and revert rules run over fake ports in tests/unit/design-loop-cli.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { main } from '../../src/cli.js'

let stderr: string[]
let priorExitCode: typeof process.exitCode

beforeEach(() => {
  stderr = []
  priorExitCode = process.exitCode
  process.exitCode = undefined
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => void stderr.push(String(line)))
})

afterEach(() => {
  vi.restoreAllMocks()
  process.exitCode = priorExitCode
})

describe('docketship design loop', () => {
  it('prints usage and exits 2 without a target', async () => {
    await main(['design', 'loop'])
    expect(process.exitCode).toBe(2)
    expect(stderr.join('\n')).toContain('usage: design loop <frame|picker> --out <dir>')
  })

  it('prints usage and exits 2 for a target it does not know', async () => {
    await main(['design', 'loop', 'poster', '--out', 'x'])
    expect(process.exitCode).toBe(2)
    expect(stderr.join('\n')).toContain('usage: design loop <frame|picker> --out <dir>')
  })

  it('prints usage and exits 2 for an unknown flag', async () => {
    await main(['design', 'loop', 'frame', '--out', 'x', '--speed', '3'])
    expect(process.exitCode).toBe(2)
    expect(stderr.join('\n')).toContain('usage: design loop <frame|picker> --out <dir>')
  })
})
