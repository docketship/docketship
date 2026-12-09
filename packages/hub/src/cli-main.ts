import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { withEnvFile } from '../../../src/config/env-file.js'
import { nodeGitHub } from '../../../src/adapters/node.ts'
import { ghCli, hubCli, lessonCli, type HubCliDeps } from './cli.ts'
import { ghTokenCli } from './cli-http.ts'

const PARENT_POLL_MS = 500

/** Starts listening for SIGTERM and SIGINT; resolves on the first one, or when the parent process changes (a closed shell, a killed thread). */
const untilStopped = (): Promise<void> =>
  new Promise<void>((resolve) => {
    const parent = process.ppid
    const timer = setInterval(() => {
      if (process.ppid !== parent) stop()
    }, PARENT_POLL_MS)
    const stop = (): void => {
      clearInterval(timer)
      resolve()
    }
    process.once('SIGTERM', stop)
    process.once('SIGINT', stop)
  })

/** The real environment, clock, signals and `fetch`: the one place the CLI reads them. */
const realDeps = (): HubCliDeps => ({
  // #3300: `DOCKETSHIP_API_TOKEN` and the hub URL come from ~/.config/docketship/env when the process environment lacks them.
  env: withEnvFile(process.env),
  fetch: (input, init) => fetch(input, init),
  out: (line) => console.log(line),
  err: (line) => console.error(line),
  pid: process.pid,
  tmpRoot: tmpdir(),
  now: () => new Date(),
  newId: randomUUID,
  untilStopped,
  readFile: (path) => readFileSync(path, 'utf8'),
  gh: nodeGitHub(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  // Loaded only here: every other `hub` command runs without the live wiring's modules.
  // The relay-login flow and the config schema load only for this command.
  relayLogin: async ({ configPath, sessionPath }) => {
    const { DEFAULT_CONFIG_DIR, HUB_RELAY_SESSION_PATH } = await import('../../../src/config/config.js')
    const { relayLoginMain } = await import('../../../src/github-app/relay-login.js')
    const { join } = await import('node:path')
    return relayLoginMain(configPath ?? join(DEFAULT_CONFIG_DIR, 'config.json'), { sessionPath: sessionPath ?? HUB_RELAY_SESSION_PATH })
  },
  // docketship#5214: a shutdown that passes its deadline exits the process from inside `serveLive`.
  serve: async (options) => (await import('./serve-live.ts')).serveLive(options, untilStopped, (code) => process.exit(code)),
})

/** The `docketship hub` entry. */
export const hubMain = (argv: string[]): Promise<number> => hubCli(argv, realDeps())

/** The `docketship gh` entry. */
export const ghMain = (argv: string[]): Promise<number> => ghCli(argv, realDeps())

/** The `docketship gh-token` entry. */
export const ghTokenMain = (argv: string[]): Promise<number> => ghTokenCli(argv, realDeps())

/** The `docketship lesson` entry. */
export const lessonMain = (argv: string[]): Promise<number> => lessonCli(argv, realDeps())
