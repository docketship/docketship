// docketship#1512: the ten commands that read --config parse their flags through parseConfigArgs, so an unknown flag fails with node's own message.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { COMMANDS } from '../../src/cli/commands.js'

const COMMAND_NAMES = ['threads', 'mirror', 'doctor', 'audit', 'audit-daily', 'bind', 'init', 'policy', 'verify-daily']

afterEach(() => vi.restoreAllMocks())

describe('an unknown flag on a command that reads --config', () => {
  it.each(COMMAND_NAMES)('%s exits 1 with node\'s Unknown option message', async (name) => {
    const entry = COMMANDS.find((candidate) => candidate.name === name)
    expect(entry, `COMMANDS has no ${name}`).toBeDefined()
    const printed: string[] = []
    vi.spyOn(console, 'error').mockImplementation((line: unknown) => void printed.push(String(line)))
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => (printed.push(String(chunk)), true))
    const code = await entry?.run(['--bogus'], { entryUrl: import.meta.url })
    expect(code).toBe(1)
    expect(printed.join('')).toContain("Unknown option '--bogus'")
  })
})
