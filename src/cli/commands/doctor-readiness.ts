// docketship#137: the readiness checks `docketship doctor` adds for repo aliases and for hub rows of numbers a repo lacks.
//
// On 2026-12-13 a `repoAliases` entry mapped an archived private repo onto the public one; the hub kept 1,380 rows for numbers that answer 404 and retried their writes every minute.
import type { GitHubPort } from '../../ports/index.js'
import type { HubStore } from '../../ports/hub-store.js'
import { errorMessage } from '../../util/errors.js'

/** The hub store file `doctor` may read and write: whether it exists on this machine, and how to open it. Absent on a machine with no hub store, and in a test that reads none. */
export interface DoctorHub {
  exists(path: string): boolean
  open(path: string, opts: { readOnly: boolean }): HubStore
}

/** What `gh api repos/<slug>` answered: the canonical name and whether the repo is archived. */
export interface RepoRead {
  full: string
  archived: boolean
}

/** One `repos/<slug>` read. A runner that answers only a name (no archived flag) reads as not archived. A missing repo throws. */
export async function readRepo(gh: Pick<GitHubPort, 'run'>, slug: string): Promise<RepoRead> {
  const out = (await gh.run(['api', `repos/${slug}`, '--jq', '.full_name + " " + (.archived | tostring)'])).stdout.trim()
  const [full = '', archived] = out.split(/\s+/)
  return { full, archived: archived === 'true' }
}

/** Why a repo cannot take writes: `<slug> is archived`, `<slug> does not resolve (<error>)`, or null when it is live. */
async function repoFault(gh: Pick<GitHubPort, 'run'>, slug: string): Promise<string | null> {
  try {
    return (await readRepo(gh, slug)).archived ? `${slug} is archived` : null
  } catch (error) {
    return `${slug} does not resolve (${errorMessage(error)})`
  }
}

/** One `alias <from> -> <to>: <fault>` line per alias whose source or target is archived or missing; an alias with two live repos prints nothing. */
export async function checkAliases(gh: Pick<GitHubPort, 'run'>, aliases: ReadonlyArray<{ from: string; to: string }>): Promise<string[]> {
  const lines: string[] = []
  for (const { from, to } of aliases) {
    for (const slug of [from, to]) {
      const fault = await repoFault(gh, slug)
      if (fault !== null) lines.push(`alias ${from} -> ${to}: ${fault}`)
    }
  }
  return lines
}

/** The repo's highest issue or PR number (they share one sequence); null when GitHub's answer is not a number. */
async function highestNumber(gh: Pick<GitHubPort, 'run'>, repo: string): Promise<number | null> {
  const out = (await gh.run(['api', `repos/${repo}/issues?state=all&sort=created&direction=desc&per_page=1`, '--jq', '.[0].number // 0'])).stdout.trim()
  const number = Number(out)
  return out !== '' && Number.isInteger(number) && number >= 0 ? number : null
}

export interface MirrorReport {
  lines: string[]
  /** Rows above a repo's highest number that were left in the hub store. */
  remaining: number
  /** Rows marked deleted by `--write`. */
  marked: number
}

/**
 * One `mirror <repo>: N rows above #<highest>` line per repo whose hub store holds issue or PR rows numbered above the repo's highest number. With `write`, each such row is
 * marked deleted (the hub's row derivation drops the rows built from them), and the total is printed as `marked N rows deleted in the hub store`.
 */
export async function checkMirror(gh: Pick<GitHubPort, 'run'>, hub: HubStore, repos: readonly string[], write: boolean): Promise<MirrorReport> {
  const report: MirrorReport = { lines: [], remaining: 0, marked: 0 }
  for (const repo of repos) {
    let highest: number | null
    try {
      highest = await highestNumber(gh, repo)
    } catch {
      continue // An unreadable repo is already reported by the tracker check.
    }
    if (highest === null) continue
    const stored = repo.toLowerCase()
    const above = {
      issues: hub.listRepo('issues', stored).filter((row) => row.number > highest),
      prs: hub.listRepo('prs', stored).filter((row) => row.number > highest),
    }
    const count = above.issues.length + above.prs.length
    if (count === 0) continue
    report.lines.push(`mirror ${repo}: ${count} rows above #${highest}`)
    if (write) {
      hub.transaction((tx) => {
        tx.remove('issues', above.issues.map((row) => ({ repo: stored, number: row.number })))
        tx.remove('prs', above.prs.map((row) => ({ repo: stored, number: row.number })))
      })
      report.marked += count
    } else {
      report.remaining += count
    }
  }
  if (report.marked > 0) report.lines.push(`marked ${report.marked} rows deleted in the hub store`)
  return report
}
