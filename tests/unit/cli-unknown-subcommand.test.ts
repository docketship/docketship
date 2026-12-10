// docketship#2220: `docketship nosuchcmd` prints the usage text to stdout and leaves the exit code at 0.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { main } from '../../src/cli.js'
import { ALPHA_VERSION, PICKER_VERSION } from '../../src/version.js'

let stdout: string[]
let stderr: string[]
let priorExitCode: typeof process.exitCode

beforeEach(() => {
  stdout = []
  stderr = []
  priorExitCode = process.exitCode
  process.exitCode = undefined
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => void stdout.push(String(line)))
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => void stderr.push(String(line)))
})

afterEach(() => {
  vi.restoreAllMocks()
  process.exitCode = priorExitCode
})

describe('the docketship binary with an unknown subcommand', () => {
  it('prints the usage text to stderr and exits 1', async () => {
    await main(['nosuchcmd'])
    expect(process.exitCode).toBe(1)
    expect(stderr.join('\n')).toContain('usage:')
    expect(stdout.join('\n')).toBe('')
  })

  it('still prints the version and exits 0 for --version', async () => {
    await main(['--version'])
    const expected = PICKER_VERSION === 'dev' || PICKER_VERSION === `v${ALPHA_VERSION}` ? ALPHA_VERSION : `${ALPHA_VERSION} (${PICKER_VERSION})`
    expect(stdout.join('\n')).toBe(expected)
    expect(stderr.join('\n')).toBe('')
    expect(process.exitCode ?? 0).toBe(0)
  })
})
