// docketship#134: a readiness check for the App permissions a repo's installation grants. `scopedTokenFor` falls back
// to a token without `actions: write` when the installation refuses it (#46), so a missing permission runs quietly
// and surfaces only when a thread cannot rerun a job. This check names each missing permission up front.

import { errorMessage } from '../util/errors.js'
import { SCOPED_PERMISSIONS, type TokenBroker } from './token-broker.js'

/** The id a readiness check list keys this check by. */
const APP_PERMISSIONS_CHECK_ID = 'github-app-permissions'

export interface AppPermissionResult {
  id: typeof APP_PERMISSIONS_CHECK_ID
  repo: string
  ok: boolean
  /** One line: what the installation lacks, or what the check could not read. */
  detail: string
  /** The URL the owner opens to apply the fix; absent when the check passes. */
  fix?: string
}

const RANK: Record<string, number> = { read: 1, write: 2, admin: 3 }

/** Checks each repo's installation against `SCOPED_PERMISSIONS`, one result per repo, in the order given. Never throws. */
export async function checkAppPermissions(broker: Pick<TokenBroker, 'installationFor' | 'appSlug'>, repos: string[]): Promise<AppPermissionResult[]> {
  const { installationFor, appSlug } = broker
  const fail = (repo: string, detail: string, fix?: string): AppPermissionResult => ({ id: APP_PERMISSIONS_CHECK_ID, repo, ok: false, detail, ...(fix === undefined ? {} : { fix }) })
  if (installationFor === undefined || appSlug === undefined) return repos.map((repo) => fail(repo, 'no GitHub App is configured, so the permissions cannot be read'))
  let slug: string
  try {
    slug = await appSlug.call(broker)
  } catch (err) {
    return repos.map((repo) => fail(repo, `cannot read the App (${errorMessage(err)})`))
  }
  const out: AppPermissionResult[] = []
  for (const repo of repos) {
    try {
      const grant = await installationFor.call(broker, repo)
      if (grant === null) {
        out.push(fail(repo, `the App is not installed on ${repo}`, `install it at https://github.com/apps/${slug}/installations/new and select ${repo}`))
        continue
      }
      const missing = Object.entries(SCOPED_PERMISSIONS).filter(([name, level]) => (RANK[grant.permissions[name] ?? ''] ?? 0) < RANK[level]!)
      if (missing.length === 0) {
        out.push({ id: APP_PERMISSIONS_CHECK_ID, repo, ok: true, detail: `the installation grants every permission the scoped token asks for` })
        continue
      }
      const lines = missing.map(([name, level]) => {
        const have = grant.permissions[name]
        return `${name}: ${level} (installation ${have === undefined ? 'does not grant it' : `grants ${have}`})`
      })
      out.push(fail(repo, `the installation lacks ${lines.join(', ')}`, `grant it at https://github.com/settings/apps/${slug}/permissions, then accept the new permissions on the installation`))
    } catch (err) {
      out.push(fail(repo, `cannot read the installation for ${repo} (${errorMessage(err)})`))
    }
  }
  return out
}
