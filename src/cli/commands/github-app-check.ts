// docketship#134: `docketship github-app check` reports each App permission a registered repo's installation does not grant.
import { readFileSync } from 'node:fs'
import { loadConfig } from '../../config/config.js'
import { layoutFor } from '../../config/local-config.js'
import { readRegistry } from '../../config/registry.js'
import { checkAppPermissions } from '../../github-app/permission-check.js'
import { startGithubAppBroker } from '../../github-app/setup.js'
import type { TokenBroker } from '../../github-app/token-broker.js'
import { parseGithubRepo } from '../../producer/picker/tracker.js'
import { errorMessage } from '../../util/errors.js'
import { parseCommandArgs } from '../args.js'

const USAGE = 'usage: docketship github-app check [--registry <path>] [--config <path>]\n'

export interface GithubAppCheckIo {
  out(text: string): void
  err(text: string): void
  /** The App broker. Defaults to the one `config.githubApp` builds. */
  broker?: Pick<TokenBroker, 'installationFor' | 'appSlug'>
}

/** Prints one `ok` or `fail` block per registered GitHub repo. Exit 0 when every repo passes, 1 when one fails or the check cannot run. */
export async function runGithubAppCheck(argv: string[], io: GithubAppCheckIo): Promise<number> {
  const parsed = parseCommandArgs(argv, { options: { registry: { type: 'string' } } }, io, USAGE)
  if (parsed === undefined) return 1
  let registryPath = parsed.values.registry
  let broker = io.broker
  let layout: ReturnType<typeof layoutFor> | undefined
  try {
    const config = loadConfig(parsed.configPath)
    registryPath ??= config.registryPath
    layout = layoutFor(config)
    broker ??= startGithubAppBroker(config.githubApp, { log: (line) => io.err(line) }) ?? undefined
  } catch (error) {
    if (registryPath === undefined || broker === undefined) {
      io.err(`${errorMessage(error)}\n`)
      return 1
    }
  }
  if (registryPath === undefined) {
    io.err('no registry configured: set registryPath in the config or pass --registry <path>\n')
    return 1
  }
  if (broker === undefined) {
    io.err('no GitHub App is configured: run docketship github-app register first\n')
    return 1
  }
  let repos: string[]
  try {
    readFileSync(registryPath, 'utf8')
    repos = [...new Set(readRegistry(registryPath, undefined, layout).flatMap((project) => parseGithubRepo(project.tracker ?? null) ?? []))]
  } catch (error) {
    io.err(`${errorMessage(error)}\n`)
    return 1
  }
  const results = await checkAppPermissions(broker, repos)
  for (const r of results) io.out(r.ok ? `ok ${r.repo}: ${r.detail}` : `fail ${r.repo}: ${r.detail}\n  fix: ${r.fix ?? 'none'}`)
  return results.every((r) => r.ok) ? 0 : 1
}

export async function githubAppCheckMain(argv: string[]): Promise<number> {
  return runGithubAppCheck(argv, { out: (line) => console.log(line), err: (line) => console.error(line) })
}
