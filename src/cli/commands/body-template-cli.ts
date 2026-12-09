// VIEWS-4 (#256): `docketship body-template <owner/repo> <story|epic|pr>` prints the body skeleton a thread writes
// into a story issue, an epic issue or a PR. Highest first: the personal copy `<templates dir>/body-<kind>.md` (VIEWS-290),
// the repo's committed file (a `.md` file, or for story and epic a `.yml` issue form), the packaged default.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_CONFIG_DIR, loadConfig } from '../../config/config.js'
import { issueFormToMarkdown } from '../../github-writes/issue-form.js'
import { renderTemplate } from '../../templates/templates.js'
import type { GitHubPort } from '../../ports/index.js'
import { ghPort } from '../../producer/issue-graph/fetch.js'

import { errorMessage } from '../../util/errors.js'
const BODY_KINDS = ['story', 'epic', 'pr'] as const
type BodyKind = (typeof BODY_KINDS)[number]

/** Where a repo commits its override for each kind; the GitHub-native locations, so the same files serve the web "New issue" and "New PR" forms. */
const REPO_BODY_PATHS: Record<BodyKind, string> = {
  story: '.github/ISSUE_TEMPLATE/story.md',
  epic: '.github/ISSUE_TEMPLATE/epic.md',
  pr: '.github/pull_request_template.md',
}

/** VIEWS-290 (#290): a repo's issue form for a kind, tried after its `.md` file. A PR template has no form format. */
const REPO_FORM_PATHS: Partial<Record<BodyKind, string[]>> = {
  story: ['.github/ISSUE_TEMPLATE/story.yml', '.github/ISSUE_TEMPLATE/story.yaml'],
  epic: ['.github/ISSUE_TEMPLATE/epic.yml', '.github/ISSUE_TEMPLATE/epic.yaml'],
}

const isBodyKind = (value: string | undefined): value is BodyKind => (BODY_KINDS as readonly (string | undefined)[]).includes(value)

const PACKAGED_FILES: Record<BodyKind, string> = { story: 'body-story', epic: 'body-epic', pr: 'body-pr' }

export interface BodyTemplateIo {
  /** VIEWS-290: the bridge's templates directory, where `body-<kind>.md` is a personal copy. */
  personalDir: string
  gh: Pick<GitHubPort, 'runSync'>
  out(text: string): void
  err(text: string): void
}

const USAGE = `usage: docketship body-template <owner/repo> <${BODY_KINDS.join('|')}>\n`

/** `gh api` exits non-zero for a non-2xx status and puts its message on stderr. */
function stderrOf(error: unknown): string {
  const stderr: unknown = typeof error === 'object' && error !== null && 'stderr' in error ? error.stderr : undefined
  return typeof stderr === 'string' ? stderr : Buffer.isBuffer(stderr) ? stderr.toString('utf8') : errorMessage(error)
}

/** One GET, no cache. A 404 means the repo has no file; any other failure warns and reads as no file, so a body is always printed. */
function readRepoFile(repo: string, path: string, io: BodyTemplateIo): string | null {
  try {
    return io.gh.runSync(['api', '-H', 'Accept: application/vnd.github.raw+json', `repos/${repo}/contents/${path}`]).stdout
  } catch (error) {
    const detail = stderrOf(error)
    if (!/\b404\b/.test(detail)) io.err(`repo template ${repo} ${path} not read (${detail.trim()}); using the packaged body\n`)
    return null
  }
}

function readRepoBody(repo: string, kind: BodyKind, io: BodyTemplateIo): string | null {
  const markdown = readRepoFile(repo, REPO_BODY_PATHS[kind], io)
  if (markdown !== null) return markdown
  for (const path of REPO_FORM_PATHS[kind] ?? []) {
    const form = readRepoFile(repo, path, io)
    if (form === null) continue
    try {
      return issueFormToMarkdown(form)
    } catch (error) {
      io.err(`repo template ${repo} ${path} not read (${errorMessage(error)}); using the packaged body\n`)
    }
  }
  return null
}

/** The personal copy for a kind, or `null` when the file is absent. Any other read failure warns and reads as absent. */
function readPersonalBody(kind: BodyKind, io: BodyTemplateIo): string | null {
  const path = join(io.personalDir, `${PACKAGED_FILES[kind]}.md`)
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) io.err(`personal template ${path} not read (${errorMessage(error)})\n`)
    return null
  }
}

export function runBodyTemplate(argv: string[], io: BodyTemplateIo): number {
  const [repo, kind, ...extra] = argv
  if (repo === undefined || !/^[^/\s]+\/[^/\s]+$/.test(repo) || !isBodyKind(kind) || extra.length > 0) {
    io.err(USAGE)
    return 2
  }
  const body = readPersonalBody(kind, io) ?? readRepoBody(repo, kind, io)
  io.out(body ?? `${renderTemplate(PACKAGED_FILES[kind], {})}\n`)
  return 0
}

/** `templatesDir` from the default bridge config when it loads, else `templates/` beside it, the directory the bridge reads for BRIEF-2. */
function personalDirOf(): string {
  try {
    const configured = loadConfig(join(DEFAULT_CONFIG_DIR, 'config.json')).templatesDir
    if (configured !== undefined) return configured
  } catch {
    // no bridge config on this machine: the default directory still applies
  }
  return join(DEFAULT_CONFIG_DIR, 'templates')
}

/** The `body-template` subcommand of `docketship`, against the real `gh`. */
export function bodyTemplateMain(argv: string[]): number {
  return runBodyTemplate(argv, { personalDir: personalDirOf(), gh: ghPort, out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text) })
}
