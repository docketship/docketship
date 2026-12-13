// #139: `docketship doctor`'s leak-guard checks. A machine that files or commits to a public repo needs a local leak denylist, and a
// `git` commit identity the pre-commit guard (`scripts/git-leak-guard.ts`) accepts. Neither line prints a denylist term or the email.
import { DENYLIST_HOME_PATH, emailHitsDenylist } from '../../core/leak-denylist.js'
import type { LeakProbes, LeakTarget, PassOutcome } from '../../readiness/probes.js'

const IDENTITY_FIX = "give that checkout a repo-local bot identity (git -C <checkout> config user.email '<login>[bot]@users.noreply.github.com')"
const DENYLIST_FIX = `create ~/${DENYLIST_HOME_PATH} (one term per line; copy it from the machine that has it), or set DOCKETSHIP_LEAK_DENYLIST to its path`

/** One line per leak check, and how many failed. Runs as the readiness list's `leak` pass. */
export async function checkLeak(probes: LeakProbes, targets: readonly LeakTarget[]): Promise<PassOutcome> {
  const lines: string[] = []
  const out = (line: string): void => void lines.push(line)
  const publics = targets.filter((target) => target.isPublic)
  if (publics.length === 0) {
    out('skip leak-denylist: the registry lists no public repo')
    return { lines, failed: 0, fix: null }
  }
  if (probes.denylist === undefined) {
    out(`fail leak-denylist: no local denylist, and the registry lists public ${publics.map((target) => target.repo).join(', ')}; fix: ${DENYLIST_FIX}`)
    out('skip leak-identity: no denylist to compare the git identity with')
    return { lines, failed: 1, fix: DENYLIST_FIX }
  }
  out(`ok leak-denylist ${probes.denylist.length} terms`)

  let failed = 0
  for (const target of publics) {
    const email = await probes.gitEmail(target.dir)
    if (email !== undefined && emailHitsDenylist(email, probes.denylist)) {
      failed += 1
      out(`fail leak-identity ${target.project}: git config user.email holds a leak denylist term, so the pre-commit guard blocks every commit; fix: ${IDENTITY_FIX}`)
    } else out(`ok leak-identity ${target.project}`)
  }
  return { lines, failed, fix: failed > 0 ? IDENTITY_FIX : null }
}
