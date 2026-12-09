// #915: the bridge's `gh` callers that name no repo (the merger, the fixer, the marker, label and snooze syncs) ran on the login, so
// their reads spent the owner's user rate limit while the App installation's budget sat unused. `ghPort` picks the installation
// token from its `repo` option, and those callers do not pass one. `withAppReads` finds the repo in the argv of a read and passes it.
// A write, a user-scoped call and a GraphQL call with no repo in its argv are left alone and keep running on the login.
import type { GitHubPort } from '../../../../src/ports/index.js'

/** `gh api` flags that make the request a write (a field turns GET into POST), so the call stays on the login. */
const WRITE_FLAGS = new Set(['-X', '--method', '-f', '-F', '--field', '--raw-field', '--input'])

const REPOS_ENDPOINT = /^repos\/([^/]+\/[^/]+)(?:\/|\?|$)/

/** The `owner/name` a read-only `gh` argv is about, or `undefined` when the argv is a write, a user-scoped call or names no repo. */
function readRepoOf(args: readonly string[]): string | undefined {
  const [command, sub] = args
  if (command === 'pr' && (sub === 'view' || sub === 'list')) {
    const at = args.indexOf('--repo')
    return at < 0 ? undefined : args[at + 1]
  }
  if (command === 'repo' && sub === 'view') return args[2]
  if (command === 'api') {
    if (args.some((arg) => WRITE_FLAGS.has(arg))) return undefined
    for (const arg of args.slice(1)) {
      const match = REPOS_ENDPOINT.exec(arg)
      if (match !== null) return match[1]
    }
  }
  return undefined
}

/** `gh`, except that a read with no `repo` option gets the repo its argv names, so `gh` picks the App token for it. */
export function withAppReads(gh: Pick<GitHubPort, 'run'>): Pick<GitHubPort, 'run'> {
  return { run: (args, opts) => gh.run(args, { ...opts, repo: opts?.repo ?? readRepoOf(args) }) }
}
