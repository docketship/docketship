// #3307: `docketship --help` lists the user commands; `--help --all` lists every command.
import { describe, expect, it } from 'vitest'
import { COMMANDS, helpText } from '../../src/cli/commands.js'
import { parseArgs } from '../../src/cli.js'

const USER_COMMANDS = ['setup', 'join', 'doctor', 'health', 'update', 'hooks', 'uninstall', 'hub', 'agent', 'frame']

describe('docketship --help (#3307)', () => {
  it('lists the user commands and --version, and no other command', () => {
    const help = helpText()
    const shown = COMMANDS.filter((c) => help.includes(c.usage)).map((c) => c.name)
    expect(shown.sort()).toEqual([...USER_COMMANDS].sort())
    expect(help).toContain('--version')
    expect(help).toContain('--harness t3|claude-code')
    expect(help.split('\n').length).toBeGreaterThan(USER_COMMANDS.length)
  })

  it('lists every command with --all', () => {
    const help = helpText(true)
    expect(COMMANDS.filter((c) => !help.includes(c.usage))).toEqual([])
    expect(COMMANDS).toHaveLength(54)
  })

  it('parses --help --all, and still runs a hidden command by name', () => {
    expect(parseArgs(['--help', '--all'])).toEqual({ command: 'help', all: true })
    expect(parseArgs(['--help'])).toEqual({ command: 'help', all: false })
    expect(parseArgs(['state'])).toEqual({ command: 'state', args: [] })
  })
})
