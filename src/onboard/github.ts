import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { OnboardContext, RepoCandidate } from './types.js'

import { errorMessage } from '../util/errors.js'
import { labelNamed } from '../core/docketship-labels.js'
import { createLabel } from '../github-writes/ensure-labels.js'
// ONBOARD-2 (#3): every lookup goes through the REST API, so none draws from the GraphQL budget that epic #7 caps (reqts/onboarding-wizard.md "Detection cost").


export interface Viewer {
  login: string
  /** The token's OAuth scopes; `null` for a token that reports none (fine-grained). */
  scopes: string[] | null
}

/** One `gh api -i user` call gives the login (body) and the scopes (`X-Oauth-Scopes` header). Throws gh's message when not signed in. */
export async function readViewer(ctx: OnboardContext): Promise<Viewer> {
  const out = (await ctx.gh.run(['api', '-i', 'user'])).stdout
  const split = out.search(/\r?\n\r?\n/)
  const head = split === -1 ? '' : out.slice(0, split)
  const body = split === -1 ? out : out.slice(split).trim()
  const header = /^x-oauth-scopes:\s*(.*)$/im.exec(head)
  const login = (JSON.parse(body) as { login?: unknown }).login
  if (typeof login !== 'string') throw new Error('gh api user answered without a login')
  return { login, scopes: header === null ? null : (header[1] ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '') }
}

/** `owner/name` of every non-archived repo the signed-in developer owns. */
async function ownedRepos(ctx: OnboardContext): Promise<string[]> {
  const out = (await ctx.gh.run(['api', 'user/repos?affiliation=owner&per_page=100&sort=pushed', '--paginate', '--jq', '.[] | select(.archived == false) | .full_name'])).stdout
  return out.split('\n').map((line) => line.trim()).filter((line) => line !== '')
}

const REMOTE_RE = /url\s*=\s*(?:git@github\.com:|https?:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com\/)([^/\s]+\/[^\s]+?)(?:\.git)?\s*$/m

function remoteOf(dir: string): string | null {
  try {
    return REMOTE_RE.exec(readFileSync(join(dir, '.git', 'config'), 'utf8'))?.[1] ?? null
  } catch {
    return null
  }
}

function subdirs(dir: string): string[] {
  try {
    return readdirSync(dir).filter((name) => !name.startsWith('.') && name !== 'node_modules').map((name) => join(dir, name)).filter((path) => statSync(path).isDirectory())
  } catch {
    return []
  }
}

/** Git checkouts with a GitHub `origin` under the roots, up to two levels deep; the first checkout found for a repo wins. Keys are lowercase `owner/name`. */
function localCheckouts(roots: string[]): Map<string, string> {
  const found = new Map<string, string>()
  const visit = (dir: string, depth: number): void => {
    const repo = remoteOf(dir)
    if (repo !== null) {
      if (!found.has(repo.toLowerCase())) found.set(repo.toLowerCase(), dir)
      return
    }
    if (depth > 0) for (const child of subdirs(dir)) visit(child, depth - 1)
  }
  for (const root of roots) for (const child of subdirs(root)) visit(child, 1)
  return found
}

/** Owned repos that have a local checkout, in the order GitHub lists them. */
export async function repoCandidates(ctx: OnboardContext): Promise<RepoCandidate[]> {
  const checkouts = localCheckouts(ctx.checkoutRoots)
  const candidates: RepoCandidate[] = []
  for (const repo of await ownedRepos(ctx)) {
    const dir = checkouts.get(repo.toLowerCase())
    if (dir !== undefined) candidates.push({ repo, dir })
  }
  return candidates
}

export interface RepoState {
  label: boolean
  epics: number
  openIssues: number
  override: boolean
}

const exists = async (ctx: OnboardContext, path: string): Promise<boolean> => {
  try {
    await ctx.gh.run(['api', path])
    return true
  } catch (error) {
    // A 404 is the answer "not there"; anything else (rate limit, auth, network) is a failure to report.
    if (/HTTP 404|Not Found/i.test(errorMessage(error))) return false
    throw error
  }
}

/** The label, the open epic issues and the override file of one repo: one REST read each, plus one for the open-issue count. */
export async function readRepoState(ctx: OnboardContext, repo: string): Promise<RepoState> {
  const [label, epics, openIssues, override] = await Promise.all([
    exists(ctx, `repos/${repo}/labels/epic`),
    ctx.gh.run(['api', `search/issues?q=repo:${repo}+label:epic+state:open+is:issue&per_page=1`, '--jq', '.total_count']).then((out) => out.stdout),
    ctx.gh.run(['api', `repos/${repo}`, '--jq', '.open_issues_count']).then((out) => out.stdout),
    exists(ctx, `repos/${repo}/contents/.github/docketship.yml`),
  ])
  return { label, epics: Number(epics.trim()) || 0, openIssues: Number(openIssues.trim()) || 0, override }
}

export async function createEpicLabel(ctx: OnboardContext, repo: string): Promise<void> {
  await createLabel(ctx.gh, repo, labelNamed('epic')!)
}

export async function createStarterEpic(ctx: OnboardContext, repo: string, doneWhen: string): Promise<string> {
  const body = `A starter epic filed by the docketship setup wizard. Edit it, or file stories under it.\n\n## Done when\n\n- \`James:\` ${doneWhen}\n`
  const out = (await ctx.gh.run(['api', `repos/${repo}/issues`, '-X', 'POST', '-f', `title=EPIC: ${doneWhen}`, '-f', `body=${body}`, '-f', 'labels[]=epic'])).stdout
  const url = (JSON.parse(out) as { html_url?: unknown }).html_url
  return typeof url === 'string' ? url : `https://github.com/${repo}/issues`
}
