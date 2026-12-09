import { join } from 'node:path'
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util'
import { DEFAULT_CONFIG_DIR } from '../config/config.js'
import { errorMessage } from '../util/errors.js'

const CONFIG_OPTION = { config: { type: 'string' } } as const

/** Flags a command takes besides `--config`, in `node:util` `parseArgs` option form, and whether it takes positional arguments. */
interface ExtraArgs<O extends ParseArgsOptionsConfig> {
  options: O
  allowPositionals?: boolean
}

/**
 * For a command whose flags are `--config <path>` and the ones in `extra`: the named path, or `config.json` in the default config dir. An unknown flag throws, with node's own message naming it, and so does a positional argument unless `extra` allows them.
 * With no `extra` (`serve`, `relay-login`) the result is just `{ configPath }`.
 */
export function parseConfigArgs(argv: string[]): { configPath: string }
export function parseConfigArgs<O extends ParseArgsOptionsConfig>(
  argv: string[],
  extra: ExtraArgs<O>,
): { configPath: string; values: ReturnType<typeof parseArgs<{ options: O & typeof CONFIG_OPTION }>>['values']; positionals: string[] }
export function parseConfigArgs<O extends ParseArgsOptionsConfig>(argv: string[], extra?: ExtraArgs<O>): { configPath: string; values?: unknown; positionals?: string[] } {
  if (extra === undefined) {
    const { values } = parseArgs({ args: argv, options: CONFIG_OPTION, strict: true, allowPositionals: false })
    return { configPath: values.config ?? join(DEFAULT_CONFIG_DIR, 'config.json') }
  }
  const { values, positionals } = parseArgs({ args: argv, options: { ...extra.options, ...CONFIG_OPTION }, strict: true, allowPositionals: extra.allowPositionals ?? false })
  const configPath = 'config' in values && typeof values.config === 'string' ? values.config : join(DEFAULT_CONFIG_DIR, 'config.json')
  return { configPath, values, positionals }
}

/** `parseConfigArgs` for a command that reports to a stream: on a bad flag it writes node's message and the usage text to `io.err` and returns undefined, and the command returns exit code 1. */
export function parseCommandArgs<O extends ParseArgsOptionsConfig>(
  argv: string[],
  extra: ExtraArgs<O>,
  io: { err(text: string): void },
  usage: string,
): ReturnType<typeof parseConfigArgs<O>> | undefined {
  try {
    return parseConfigArgs(argv, extra)
  } catch (err) {
    io.err(`${errorMessage(err)}\n${usage}`)
    return undefined
  }
}
