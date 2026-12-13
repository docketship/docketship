// docketship#136: a repo that lacks a label docketship lists (`src/core/docketship-labels.ts`) refuses a write that adds it, or takes it as a bare grey label.
// `ensureLabels` runs before such a write and creates each missing listed label with the list's colour and description. `missingLabels` is the readiness check
// `docketship doctor` runs, and `createLabel` is what `doctor --write` runs for each result.
import { DOCKETSHIP_LABELS, labelNamed, type DocketshipLabel } from '../core/docketship-labels.js'
import type { GhRunOptions, GitHubPort } from '../ports/index.js'
import { errorMessage } from '../util/errors.js'

type Gh = Pick<GitHubPort, 'run'>

const NOT_FOUND = /HTTP 404|Not Found/i
const ALREADY_EXISTS = /already_exists|already exists/i

async function exists(gh: Gh, repo: string, name: string, opts?: GhRunOptions): Promise<boolean> {
  try {
    await gh.run(['api', `repos/${repo}/labels/${encodeURIComponent(name)}`], opts)
    return true
  } catch (error) {
    // A 404 is the answer "not there"; a rate limit, an auth failure or a network error is a failure to report.
    if (NOT_FOUND.test(errorMessage(error))) return false
    throw error
  }
}

/** Creates one label with the list's colour and description. A create that finds the label already there (another writer won the race) counts as done. */
export async function createLabel(gh: Gh, repo: string, label: DocketshipLabel, opts?: GhRunOptions): Promise<void> {
  try {
    await gh.run(['api', `repos/${repo}/labels`, '-X', 'POST', '-f', `name=${label.name}`, '-f', `color=${label.color}`, '-f', `description=${label.description}`], opts)
  } catch (error) {
    if (!ALREADY_EXISTS.test(errorMessage(error))) throw error
  }
}

/** Creates each listed label in `names` that `repo` lacks, then returns. A name the list does not hold is left to the caller's write. */
export async function ensureLabels(gh: Gh, repo: string, names: readonly string[], opts?: GhRunOptions): Promise<void> {
  for (const name of new Set(names)) {
    const label = labelNamed(name)
    if (label === undefined || (await exists(gh, repo, name, opts))) continue
    await createLabel(gh, repo, label, opts)
  }
}

/** The listed labels `repo` lacks, in list order. GitHub compares label names without regard to case, so this does too. */
export async function missingLabels(gh: Gh, repo: string, opts?: GhRunOptions): Promise<DocketshipLabel[]> {
  const out = (await gh.run(['api', '--paginate', `repos/${repo}/labels?per_page=100`, '--jq', '.[].name'], opts)).stdout
  const held = new Set(out.split('\n').map((line) => line.trim().toLowerCase()).filter((line) => line !== ''))
  return DOCKETSHIP_LABELS.filter((label) => !held.has(label.name.toLowerCase()))
}
