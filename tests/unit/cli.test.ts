import { describe, expect, it } from 'vitest'
import { parseArgs } from '../../src/cli.js'

describe('parseArgs', () => {
  it('routes init with the rest of argv', () => {
    expect(parseArgs(['init'])).toEqual({ command: 'init', args: [] })
  })

  it('routes issue-status with the rest of argv', () => {
    expect(parseArgs(['issue-status', 'o/r', '5', 'deferred', '--until', '2026-11-01'])).toEqual({
      command: 'issue-status',
      args: ['o/r', '5', 'deferred', '--until', '2026-11-01'],
    })
  })

  it('routes done-check with the rest of argv (#950)', () => {
    expect(parseArgs(['done-check', 'o/r', '9'])).toEqual({ command: 'done-check', args: ['o/r', '9'] })
  })

  it('routes mirror with the rest of argv (#1140)', () => {
    expect(parseArgs(['mirror', 'sync', 'o/r', '--force'])).toEqual({ command: 'mirror', args: ['sync', 'o/r', '--force'] })
  })

  it('routes verify-live with the rest of argv', () => {
    expect(parseArgs(['verify-live', 'abc1234'])).toEqual({ command: 'verify-live', args: ['abc1234'] })
  })

  it('no longer routes webhook-setup (#1423)', () => {
    expect(parseArgs(['webhook-setup', '--channel', 'https://smee.example.com/x'])).toEqual({ command: 'unknown', name: 'webhook-setup' })
  })

  it('takes --config', () => {
    expect(parseArgs(['init', '--config', '/tmp/c.json'])).toEqual({ command: 'init', args: ['--config', '/tmp/c.json'] })
  })

  it('handles --version and unknown input', () => {
    expect(parseArgs(['--version'])).toEqual({ command: 'version' })
    expect(parseArgs([])).toEqual({ command: 'help', all: false })
    expect(parseArgs(['help'])).toEqual({ command: 'help', all: false })
    expect(parseArgs(['--help'])).toEqual({ command: 'help', all: false })
    expect(parseArgs(['nosuchcmd'])).toEqual({ command: 'unknown', name: 'nosuchcmd' })
  })
})
