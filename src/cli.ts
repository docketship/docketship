#!/usr/bin/env node
import { isEntrypoint } from './entrypoint.js'
import { errorMessage } from './util/errors.js'
import { ALPHA_VERSION, PICKER_VERSION } from './version.js'
import { COMMANDS, helpText } from './cli/commands.js'
import { setOwner } from './core/owner.js'
import { localLabelFromConfigFile, ownerFromConfigFile, repoAliasesFromConfigFile } from './config/owner-boot.js'
import { setRepoAliases } from './core/repo-alias.js'
import { setStepMachine } from './core/step-machine.js'
import { setOutboundGuard } from './github-writes/story-file.js'
import { ownRepoOutboundGuard } from './adapters/leak-denylist-live.js'

export { resolvePagePaths } from './cli/page-paths.js'

/** A command (`{ command, args }`: the argv after its name), `--version`, the help text, or a name outside `COMMANDS` (`unknown`, exit 1). */
export type Command = { command: string; args: string[] } | { command: 'version' } | { command: 'help'; all: boolean } | { command: 'unknown'; name: string }

const HELP_WORDS = new Set(['help', '--help', '-h'])

export function parseArgs(argv: string[]): Command {
  const entry = COMMANDS.find((candidate) => candidate.name === argv[0])
  if (entry !== undefined) return { command: entry.name, args: argv.slice(1) }
  if (argv.includes('--version')) return { command: 'version' }
  if (argv[0] === undefined || HELP_WORDS.has(argv[0])) return { command: 'help', all: argv.includes('--all') }
  return { command: 'unknown', name: argv[0] }
}

/** Maps a failed command to one stderr line and exit code 1; a second bridge against the same registry takes this path. */
export function reportCliError(error: unknown, io: { stderr(line: string): void; exit(code: number): void }): void {
  io.stderr(errorMessage(error))
  io.exit(1)
}

export async function main(argv: string[]): Promise<void> {
  const cmd = parseArgs(argv)
  if (cmd.command === 'version') {
    console.log(PICKER_VERSION === 'dev' || PICKER_VERSION === `v${ALPHA_VERSION}` ? ALPHA_VERSION : `${ALPHA_VERSION} (${PICKER_VERSION})`)
    return
  }
  if (cmd.command === 'help') {
    console.log(helpText('all' in cmd && cmd.all))
    return
  }
  if (cmd.command === 'unknown' && 'name' in cmd) {
    console.error(`unknown command: ${cmd.name}`)
    console.error(helpText())
    process.exitCode = 1
    return
  }
  const owner = ownerFromConfigFile()
  if (owner !== undefined) setOwner(owner)
  setRepoAliases(repoAliasesFromConfigFile())
  setStepMachine(localLabelFromConfigFile())
  setOutboundGuard(ownRepoOutboundGuard)
  const entry = COMMANDS.find((candidate) => candidate.name === cmd.command)
  if (entry === undefined || !('args' in cmd)) return
  const code = await entry.run(cmd.args, { entryUrl: import.meta.url })
  if (typeof code === 'number') process.exitCode = code
}

if (isEntrypoint(import.meta.url, process.argv[1])) {
  main(process.argv.slice(2)).catch((error: unknown) =>
    reportCliError(error, { stderr: (line) => console.error(line), exit: (code) => { process.exitCode = code } }),
  )
}
