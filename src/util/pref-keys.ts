/**
 * The prefs keys a bridge route owns. The generic `PUT /api/me/prefs/:key` answers 400 for each of them, so a page must never send one.
 * No zod or node imports here: `src/page/main.tsx` bundles this module for the browser.
 */

/** The prefs keys every Settings card writes under; the generic `PUT /api/me/prefs/:key` route refuses them. */
export const SETTINGS_KEY_PREFIX = 'settings:'

/** The hooks card's switch: `hooks:gh-app-write` reads `off` to let a `gh` write post on the owner's login again. Unset reads as on, the default the hook ships with. */
export const GH_APP_WRITE_KEY = 'hooks:gh-app-write'

/** True unless the switch wrote `off`; an absent or unreadable value keeps the hook on. The hook process and the Settings card both read this. */
export function ghAppWriteEnabled(prefs: Record<string, string>): boolean {
  return prefs[GH_APP_WRITE_KEY] !== 'off'
}

/** docketship autostart-allowlist: the key holding the ordered repos autostart may start in, a JSON array of lowercase `owner/repo` names. Unset: policy alone decides. */
export const AUTOSTART_REPOS_KEY = 'autostart:repos'

/** docketship#2952: the keys holding the owner's priority order, one per repo: `story-order:owner/repo` (lowercase), a JSON `RepoOrder`. Only the hub's `order` service writes them. */
export const STORY_ORDER_PREFIX = 'story-order:'

/** The key a repo's priority order is stored under. */
export const storyOrderKey = (repo: string): string => `${STORY_ORDER_PREFIX}${repo.toLowerCase()}`

/** docketship#4304: the keys holding when a repo was switched off, one per repo: `repo-off-at:owner/repo` (lowercase), an ISO instant, or empty once the repo is on again. Only the hub's repo switch writes them. */
export const REPO_OFF_AT_PREFIX = 'repo-off-at:'

/** The key a repo's switched-off time is stored under. */
export const repoOffAtKey = (repo: string): string => `${REPO_OFF_AT_PREFIX}${repo.toLowerCase()}`

/** True for a key that `GET /api/me/prefs` returns but `PUT /api/me/prefs/:key` refuses. */
export function isRouteOwnedPrefKey(key: string): boolean {
  return key === AUTOSTART_REPOS_KEY || key.startsWith(SETTINGS_KEY_PREFIX) || key.startsWith(STORY_ORDER_PREFIX) || key.startsWith(REPO_OFF_AT_PREFIX)
}
