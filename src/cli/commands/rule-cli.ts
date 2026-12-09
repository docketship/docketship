// docketship#4271: `docketship rule <file>` prints one trigger rule from `src/templates/rules/`, with the commands, owner and profile a brief would have filled in.
import { BARE_PROFILE, FULL_PROFILE, type ProviderProfile } from '../../core/provider-profile.js'
import { renderRule, ruleFiles } from '../../templates/templates.js'

const USAGE = 'usage: docketship rule <file> [--autostart] [--bare] [--no-slash-goal] [--no-stop-hook] [--no-ask-tool] [--no-mcp]\nPrints the trigger rule `rules/<file>.md` named in a brief.'

interface RuleIo {
  out: (text: string) => void
  err: (text: string) => void
}

const CAPABILITY_FLAGS = { '--no-slash-goal': 'slashGoal', '--no-stop-hook': 'stopHook', '--no-ask-tool': 'askTool', '--no-mcp': 'mcp' } as const satisfies Record<string, keyof ProviderProfile>

/** The `--autostart` and profile flags `ruleCommand` writes into a brief, read back. `undefined` for a flag this command does not know. */
function parseRuleFlags(flags: string[]): { autostart: boolean; profile: ProviderProfile } | undefined {
  let autostart = false
  let profile: ProviderProfile = FULL_PROFILE
  for (const flag of flags) {
    if (flag === '--autostart') autostart = true
    else if (flag === '--bare') profile = BARE_PROFILE
    else if (flag in CAPABILITY_FLAGS) profile = { ...profile, [CAPABILITY_FLAGS[flag as keyof typeof CAPABILITY_FLAGS]]: false }
    else return undefined
  }
  return { autostart, profile }
}

/** Exit code 0 with the rule on `out`; 2 with a message on `err` for a missing name, an unknown flag or an unknown rule file. */
export function runRule(argv: string[], io: RuleIo): number {
  const names = argv.filter((arg) => !arg.startsWith('--'))
  const parsed = parseRuleFlags(argv.filter((arg) => arg.startsWith('--')))
  const [name] = names
  if (names.length !== 1 || name === undefined || parsed === undefined) {
    io.err(`${USAGE}\nrules: ${ruleFiles().map((f) => f.replace(/\.md$/, '')).join(', ')}\n`)
    return 2
  }
  try {
    io.out(`${renderRule(name, parsed.autostart, parsed.profile)}\n`)
    return 0
  } catch (error) {
    io.err(`${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }
}

/** The `rule` subcommand of `docketship`. */
export function ruleMain(argv: string[]): number {
  return runRule(argv, { out: (text) => void process.stdout.write(text), err: (text) => void process.stderr.write(text) })
}
