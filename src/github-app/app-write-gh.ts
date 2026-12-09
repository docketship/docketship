// docketship#5134: `issue-status` and `epic-verify` write as the docketship App. Their `gh` calls carry the repo's installation token, looked up
// on the hub as `docketship gh-token <repo>` does, so a comment shows `docketship[bot]` and not the signed-in person.

import { readEnv, withEnvFile } from '../config/env-file.js'
import { ports, type GitHubPort } from '../ports/index.js'
import { ghTokenCli } from '../../packages/hub/src/cli-http.ts'

/** What the hub's `:token` answers for a repo no App installation covers; every other failure says something else (#4396). */
export const NO_INSTALLATION = 'No GitHub App installation covers the requested repo'

type TokenLookup = { env: NodeJS.ProcessEnv } | 'login' | null

/**
 * The environment for a write to `repo`: `GH_TOKEN` set to the App installation token (`{ env }`); `'login'` when no installation covers the repo or this machine
 * names no hub; null after any other lookup failure, which `err` quotes (the command then writes nothing).
 */
async function appWriteEnv(repo: string, err: (text: string) => void, envFile?: string): Promise<TokenLookup> {
  const env = withEnvFile(ports().env.all(), envFile)
  if (readEnv(env, 'HUB_URL') === undefined) {
    err('DOCKETSHIP_HUB_URL is not set, so no App token: writing on the stored gh login\n')
    return 'login'
  }
  const lines: string[] = []
  const errors: string[] = []
  const code = await ghTokenCli([repo], { env, fetch: ports().env.fetch, out: (line) => void lines.push(line), err: (line) => void errors.push(line) })
  const token = lines[0]
  if (code === 0 && token !== undefined) return { env: { ...ports().env.all(), GH_TOKEN: token } }
  // The hub's 503 hint quotes `NO_INSTALLATION` after any failed lookup, so only the lines that are not hints answer.
  if (errors.some((line) => !line.startsWith('hint: ') && line.includes(NO_INSTALLATION))) return 'login'
  err(`no GitHub App token for ${repo}, so nothing was written:\n${errors.join('\n')}\n`)
  return null
}

/**
 * `gh` for a command that writes to `repo`: every call carries the App installation token. `gh` itself, so the stored login, when no installation
 * covers the repo or this machine names no hub. Null after any other lookup failure, which `err` quotes; the command then writes nothing.
 */
export async function appWriteGh(repo: string, gh: Pick<GitHubPort, 'runSync'>, err: (text: string) => void, envFile?: string): Promise<Pick<GitHubPort, 'runSync'> | null> {
  const found = await appWriteEnv(repo, err, envFile)
  if (found === null) return null
  if (found === 'login') return gh
  return { runSync: (args, opts) => gh.runSync(args, { ...opts, env: found.env }) }
}

/** docketship#5370: `appWriteGh` for a caller that runs `gh` async (`run`). */
export async function appWriteGhAsync(repo: string, gh: Pick<GitHubPort, 'run'>, err: (text: string) => void, envFile?: string): Promise<Pick<GitHubPort, 'run'> | null> {
  const found = await appWriteEnv(repo, err, envFile)
  if (found === null) return null
  if (found === 'login') return gh
  return { run: (args, opts) => gh.run(args, { ...opts, env: found.env }) }
}

/** `gh` env names that carry a login's token; a write under an installation token drops them so `gh` reads `GH_TOKEN` alone. */
const LOGIN_TOKEN_VARS = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']

/**
 * docketship#5370: the hub holds the App broker itself, so its writes take the installation token in process, not through the hub's own `:token` route.
 * A call with `opts.repo` runs with `GH_TOKEN` set to `tokenFor(repo)`; a repo the App does not cover (null) runs on the login, as `appWriteGh` does.
 * A lookup that throws fails the call, so a failed mint never writes under the login (#4396).
 */
export function tokenWriteGh(gh: Pick<GitHubPort, 'run'>, tokenFor: (repo: string) => Promise<string | null>, baseEnv: NodeJS.ProcessEnv): Pick<GitHubPort, 'run'> {
  return {
    async run(args, opts) {
      const repo = opts?.repo
      const token = repo === undefined ? null : await tokenFor(repo)
      if (token === null || token.trim() === '') return gh.run(args, opts)
      const env: NodeJS.ProcessEnv = { ...baseEnv, ...opts?.env }
      for (const name of LOGIN_TOKEN_VARS) delete env[name]
      env.GH_TOKEN = token
      return gh.run(args, { ...opts, env })
    },
  }
}

/**
 * docketship#5370: the repo a `post <owner/repo> <number> --file <path>` command (`brief post`, `run post`) writes to, or null for any other command or a usage error,
 * so those two ask for no token when they will write nothing. `--file`, `--head` and `--pr` may come in any order.
 */
export function postRepoOf(argv: readonly string[]): string | null {
  const [sub, ...rest] = argv
  if (sub !== 'post') return null
  const positional: string[] = []
  let hasFile = false
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === '--file') {
      hasFile = true
      i += 1
    } else if (arg === '--head') i += 1
    else if (arg !== undefined && !arg.startsWith('--')) positional.push(arg)
  }
  const [repo, number] = positional
  return hasFile && repo !== undefined && /^[^/\s]+\/[^/\s]+$/.test(repo) && number !== undefined && /^\d+$/.test(number) ? repo : null
}
