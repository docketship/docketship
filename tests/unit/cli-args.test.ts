// docketship#1407: src/cli/args.ts wraps node:util parseArgs for the commands that read --config; docketship#1512 adds the flags a command takes besides it.
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_CONFIG_DIR } from '../../src/config/config.js'
import { parseConfigArgs } from '../../src/cli/args.js'

describe('parseConfigArgs', () => {
  it('returns the path after --config', () => {
    expect(parseConfigArgs(['--config', '/tmp/c.json'])).toEqual({ configPath: '/tmp/c.json' })
  })

  it('returns the default config.json path when the flag is absent', () => {
    expect(parseConfigArgs([])).toEqual({ configPath: join(DEFAULT_CONFIG_DIR, 'config.json') })
  })

  it('throws on an unknown flag', () => {
    expect(() => parseConfigArgs(['--confg', '/tmp/c.json'])).toThrow(/--confg/)
  })

  it('throws on a stray positional argument', () => {
    expect(() => parseConfigArgs(['extra'])).toThrow(/extra/)
  })

  it('returns the extra flags and the positionals beside --config', () => {
    const parsed = parseConfigArgs(['--config', '/tmp/c.json', '--force', '--scope', 'story', 'o/r'], { options: { force: { type: 'boolean' }, scope: { type: 'string' } }, allowPositionals: true })
    expect(parsed.configPath).toBe('/tmp/c.json')
    expect(parsed.values.force).toBe(true)
    expect(parsed.values.scope).toBe('story')
    expect(parsed.positionals).toEqual(['o/r'])
  })

  it('throws on a flag that neither --config nor the extra options name', () => {
    expect(() => parseConfigArgs(['--bogus'], { options: { force: { type: 'boolean' } } })).toThrow(/Unknown option '--bogus'/)
  })

  it('throws on a positional unless the extra options allow one', () => {
    expect(() => parseConfigArgs(['extra'], { options: {} })).toThrow(/extra/)
    expect(parseConfigArgs(['extra'], { options: {}, allowPositionals: true }).positionals).toEqual(['extra'])
  })
})
