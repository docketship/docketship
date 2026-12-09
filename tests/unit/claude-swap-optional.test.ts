// #2348: claude-swap detection is optional. A machine without `claude-swap` logs no failure.
import { describe, expect, it } from 'vitest'
import { claudeSwapOnPath, selectModel } from '../../src/model-select/index.js'

const enoent = (): Error => new Error('spawn claude-swap ENOENT')

const deps = (runSwap: () => Promise<string>): Parameters<typeof selectModel>[0] => ({
  env: {},
  fetch: (() => Promise.reject(new Error('no fetch'))) as unknown as typeof fetch,
  runSwap,
  issueText: async () => ({ title: 't', body: 'Triage: Standard' }),
})
const input = { repo: 'a/b', number: 1, title: 't' }

describe('selectModel without claude-swap (#2348)', () => {
  it('stays on the Claude lane and notes no claude-swap failure when the binary is missing', async () => {
    const picked = await selectModel(deps(async () => { throw enoent() }), input)
    expect(picked.lane).toBe('claude')
    expect(picked.notes.join('\n')).not.toMatch(/claude-swap/)
  })

  it('still notes a claude-swap run that fails for another reason', async () => {
    const picked = await selectModel(deps(async () => { throw new Error('claude-swap exited 2') }), input)
    expect(picked.notes.join('\n')).toContain('claude-swap failed: claude-swap exited 2')
  })

  it('runs with no runSwap at all', async () => {
    const { runSwap: _drop, ...rest } = deps(async () => '')
    const picked = await selectModel(rest, input)
    expect(picked.lane).toBe('claude')
    expect(picked.notes.join('\n')).not.toMatch(/claude-swap/)
  })
})

describe('claudeSwapOnPath (#2348)', () => {
  const only = (...files: string[]) => (path: string) => files.includes(path)

  it('finds claude-swap or cswap in any PATH directory', () => {
    expect(claudeSwapOnPath('/usr/bin:/opt/tools/bin', only('/opt/tools/bin/claude-swap'))).toBe(true)
    expect(claudeSwapOnPath('/usr/bin:/opt/tools/bin', only('/usr/bin/cswap'))).toBe(true)
  })

  it('reads an unset or empty PATH, or a PATH without either name, as not installed', () => {
    expect(claudeSwapOnPath(undefined, () => true)).toBe(false)
    expect(claudeSwapOnPath('', () => true)).toBe(false)
    expect(claudeSwapOnPath('/usr/bin:/bin', only())).toBe(false)
  })
})
