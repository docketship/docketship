// #135: `docketship doctor`'s repo-token check. It requests an App installation token through the hub's `repos/:owner/:name:token` route with each credential
// kind the machine's env file holds, and fails naming the kind and the route when the hub refuses one. Printing a credential or a returned token is out of scope:
// a line names the env variable, the route and the HTTP status, never a value.
import type { Fetch } from '../../ports/types.js'
import { errorMessage } from '../../util/errors.js'

/** One credential kind of the env file: the variable's name and its value. The value goes into the request's header and nowhere else. */
export interface RepoTokenCredential {
  name: 'DOCKETSHIP_API_TOKEN' | 'DOCKETSHIP_HUB_TOKEN'
  value: string
}

export interface RepoTokenProbe {
  /** `DOCKETSHIP_HUB_URL` from the process environment or the env file; undefined when neither sets it. */
  hubUrl: string | undefined
  /** The credential kinds the machine holds, one entry per non-empty variable. */
  credentials: readonly RepoTokenCredential[]
  fetch: Fetch
}

const KIND_FIX: Record<RepoTokenCredential['name'], string> = {
  DOCKETSHIP_API_TOKEN: 'mint a `write` token in the hub\'s Settings (or run `docketship join <code>`), or update the hub so its route table lets that credential kind reach `repos/:owner/:name:token` (`packages/hub/src/auth-routes.ts`)',
  DOCKETSHIP_HUB_TOKEN: 'run `docketship setup` on the hub machine (or `docketship join <code>` on another) to mint a named token, or update the hub so its route table lets that credential kind reach `repos/:owner/:name:token`',
}

/** Runs the check for `repo` (`owner/name`), prints one line per credential kind through `out`, and returns how many kinds failed. */
export async function checkRepoToken(probe: RepoTokenProbe, repo: string, out: (line: string) => void): Promise<number> {
  if (probe.hubUrl === undefined) {
    out('skip repo-token: DOCKETSHIP_HUB_URL is not set (this machine reaches no hub)')
    return 0
  }
  if (probe.credentials.length === 0) {
    out('skip repo-token: neither DOCKETSHIP_API_TOKEN nor DOCKETSHIP_HUB_TOKEN is set')
    return 0
  }
  const route = `/api/repos/${repo}:token`
  const url = `${probe.hubUrl.replace(/\/+$/, '')}${route}`
  let failed = 0
  for (const credential of probe.credentials) {
    const label = `repo-token ${credential.name}: POST ${route}`
    try {
      const response = await probe.fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${credential.value}`, Accept: 'application/json', 'Content-Type': 'application/json' }, body: '{}' })
      if (!response.ok) {
        failed += 1
        out(`fail ${label} answered ${response.status}; fix: ${KIND_FIX[credential.name]}`)
        continue
      }
      let body: unknown
      try {
        body = await response.json()
      } catch {
        body = undefined
      }
      const token = typeof body === 'object' && body !== null ? (body as { token?: unknown }).token : undefined
      if (typeof token === 'string' && token !== '') out(`ok ${label} returned a token`)
      else {
        failed += 1
        out(`fail ${label} answered ${response.status} with no token; fix: update the hub, whose \`repos/:owner/:name:token\` route must answer {"token", "expiresAt"}`)
      }
    } catch (error) {
      failed += 1
      out(`fail ${label} could not reach the hub at ${probe.hubUrl}: ${errorMessage(error).split('\n')[0] ?? 'failed'}; fix: start the hub or correct DOCKETSHIP_HUB_URL in ~/.config/docketship/env`)
    }
  }
  return failed
}
