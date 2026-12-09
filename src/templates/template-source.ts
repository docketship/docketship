// BRIEF-2 (#104): which files can replace a packaged default template. Highest first: the personal copy
// `<personalDir>/<action>.md`, then the repo's committed `.github/docketship/templates/<action>.md`.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ActionTarget } from '../../packages/hub/src/rows/action-target.js'
import type { GitHubPort } from '../ports/index.js'
import { parseHttpHead } from '../producer/picker/async-lookups.js'
import { bodyOf } from '../policy/repo-file.js'
import type { TemplateAction, TemplateOverride } from './templates.js'

import { errorMessage } from '../util/errors.js'
/** CONFIG-2 names the repo's committed file `.github/docketship.yml`; the templates directory shares its name. */
export const REPO_TEMPLATES_DIR = '.github/docketship/templates'

/** The override layers for one action in one repo, highest first; empty means the packaged default. `repo` is `null` for a row with no GitHub repo. */
export type TemplateSource = (action: TemplateAction, repo: string | null) => Promise<TemplateOverride[]>

export interface TemplateSourceDeps {
  /** Where personal copies live: `templates/` in the bridge's config directory. */
  personalDir: string
  /** The REST contents API reader; absent means no repo template is read. */
  gh?: Pick<GitHubPort, 'run'>
  warn(message: string): void
}

async function readPersonal(deps: TemplateSourceDeps, action: TemplateAction): Promise<TemplateOverride | null> {
  const path = join(deps.personalDir, `${action}.md`)
  try {
    return { text: await readFile(path, 'utf8'), source: 'personal' }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null
    deps.warn(`personal template ${path} not read: ${errorMessage(error)}`)
    return null
  }
}

/**
 * One GET per call, no cache, so a committed edit reaches the next Start. A 404 means the repo has no such template.
 * Any other failure is logged and reads as no template. `gh` exits 1 and prints the response on stdout for a non-2xx status.
 */
async function readRepo(deps: TemplateSourceDeps, action: TemplateAction, repo: string): Promise<TemplateOverride | null> {
  if (deps.gh === undefined) return null
  const path = `${REPO_TEMPLATES_DIR}/${action}.md`
  let raw: string
  try {
    raw = (await deps.gh.run(['api', '-i', '-H', 'Accept: application/vnd.github.raw+json', `repos/${repo}/contents/${path}`], { repo })).stdout
  } catch (error) {
    const stdout: unknown = typeof error === 'object' && error !== null && 'stdout' in error ? error.stdout : undefined
    const status = parseHttpHead(stdout).status
    if (status === 404) return null
    deps.warn(`repo template ${repo} ${path} not read (${status === null ? errorMessage(error) : `status ${status}`}); using the next layer`)
    return null
  }
  const status = parseHttpHead(raw).status
  if (status !== 200) {
    deps.warn(`repo template ${repo} ${path} not read (status ${status ?? 'none'}); using the next layer`)
    return null
  }
  return { text: bodyOf(raw), source: 'repo' }
}

export function createTemplateSource(deps: TemplateSourceDeps): TemplateSource {
  return async (action, repo) => {
    const layers: TemplateOverride[] = []
    const personal = await readPersonal(deps, action)
    if (personal !== null) layers.push(personal)
    const committed = repo === null ? null : await readRepo(deps, action, repo)
    if (committed !== null) layers.push(committed)
    return layers
  }
}

const GITHUB_URL = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/(?:issues|pull)\/\d+/

/** The `owner/name` of the repo a row's issue or PR URL names, or `null` for a row with neither. */
export function repoOf(option: Pick<ActionTarget, 'url' | 'prUrl'>): string | null {
  for (const url of [option.url, option.prUrl]) {
    const match = url === undefined ? null : GITHUB_URL.exec(url)
    if (match?.[1] !== undefined) return match[1]
  }
  return null
}
