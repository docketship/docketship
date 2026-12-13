// Story #4312: the one function that files a story. A story needs an epic and a `## Related` section, and the hub holds a story without them in Draft until a
// cleanup thread repairs it. Every filer (the `story file` command, the hub's flag, heal, touchpoint and walkthrough filers, the review follow-up, the daily
// verify) calls `fileStory`, so the two steps run at the moment the issue is created instead of living in thread prose.
import { z } from 'zod'
import { findOutboundLeaks, redactOutbound, type OutboundLeakOptions } from '../core/outbound-leak.js'
import type { GhRunOptions, GitHubPort } from '../ports/index.js'
import { ensureLabels } from './ensure-labels.js'
import { findIssueUrl } from './issue-ref.js'
import { findRelated, lookupRelated } from '../cli/commands/story-related-cli.js'
import { candidatesWithoutOverlap, missingOverlapMessage, parseOverlapLines, supersededNumbers, type RelatedCandidate } from '../core/overlap.js'

interface FileStoryInput {
  repo: string
  /** The epic's issue number. The story is created as its sub-issue. */
  parent: number
  title: string
  body: string
  labels?: readonly string[]
  /** Optional outbound leak check policy; secrets are always blocked, and when `isPublic` is true private paths/hosts/denylist terms are blocked too. */
  publicGuard?: OutboundLeakOptions
  /** #166: refuse the filing unless the body's `## Overlap` section names each candidate the `story related` lookup returns, and close each `supersedes` story once the new one exists. The `story file` command sets it; the hub's automated filers leave it off. */
  requireOverlap?: boolean
}

interface FiledStory {
  number: number
  url: string
}

/** A story the filer refuses before it creates anything: no epic, a full epic, or a body with no `## Done when`. */
export class StoryFileError extends Error {
  override name = 'StoryFileError'
}

/** docketship#4590: the issue exists, and its link or its `## Related` write failed. A second filing would duplicate it, so the message and `url` name it. */
export class StoryIncompleteError extends Error {
  override name = 'StoryIncompleteError'
  constructor(readonly url: string, message: string) {
    super(message)
  }
}

/** The guard for text a filer did not author, by target repo; null: none. The hub and the CLI install it at boot (`setOutboundGuard`), since the denylist is a local file. */
let outboundGuard: (repo: string) => OutboundLeakOptions | null = () => null

/** Installs the guard `fileStory` and `ensureEpic` apply when a caller passes no `publicGuard`; `() => null` clears it. */
export function setOutboundGuard(next: (repo: string) => OutboundLeakOptions | null): void {
  outboundGuard = next
}

/** The most sub-issues GitHub links under one issue. */
const MAX_SUB_ISSUES = 100

const ParentSchema = z.object({ sub_issues_summary: z.object({ total: z.number() }).optional() })
const ChildSchema = z.object({ id: z.number().int() })

const DONE_WHEN = /^#{2,}\s*Done when\b/im
const RELATED = /^#{2,}\s*Related\b/im

type Gh = Pick<GitHubPort, 'run'>

/** Story #4517: the label of a story that names one failing test. Two open stories under it never name the same test file. */
const RED_CHECK_LABEL = 'mechanical/red-check'
const TEST_FILE = /[\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?/g

/** The test files a body names, as repo paths (a leading `./` stripped), in first-seen order. */
const testFilesNamed = (body: string): string[] => [...new Set([...body.matchAll(TEST_FILE)].map((m) => m[0].replace(/^\.\//, '')))]

/**
 * The open `mechanical/red-check` story whose body names a test file `body` names, with that file; null when none does. A failed lookup returns null: the
 * story files, because a refused filing loses the follow-up, and a duplicate costs one close.
 */
async function openRedCheckNaming(gh: Gh, repo: string, body: string, opts?: GhRunOptions): Promise<{ url: string; file: string } | null> {
  const files = testFilesNamed(body)
  if (files.length === 0) return null
  try {
    const open = JSON.parse((await gh.run(['issue', 'list', '--repo', repo, '--label', RED_CHECK_LABEL, '--state', 'open', '--limit', '200', '--json', 'number,url,body'], opts)).stdout) as Array<{ url: string; body: string | null }>
    for (const issue of open) {
      const file = testFilesNamed(issue.body ?? '').find((named) => files.includes(named))
      if (file !== undefined) return { url: issue.url, file }
    }
  } catch {
    return null
  }
  return null
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? 'unknown error'

const readIssue = async (gh: Gh, repo: string, number: number, opts?: GhRunOptions): Promise<unknown> => JSON.parse((await gh.run(['api', `repos/${repo}/issues/${number}`], opts)).stdout)

const subIssuesHeld = async (gh: Gh, repo: string, number: number, opts?: GhRunOptions): Promise<number> => ParentSchema.parse(await readIssue(gh, repo, number, opts)).sub_issues_summary?.total ?? 0

/** docketship#4597: whether GitHub can link one more sub-issue under issue `number`. */
export const hasRoom = async (gh: Gh, repo: string, number: number, opts?: GhRunOptions): Promise<boolean> => (await subIssuesHeld(gh, repo, number, opts)) < MAX_SUB_ISSUES

/** One `## Related` bullet per lookup line. The filer reads no candidate, so it judges none: each carries `unjudged` where a thread writes agrees or conflicts. */
function relatedSection(lookup: string): string {
  const bullets = lookup
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const none = /^no candidates found; search run: (.*)$/.exec(line)
      if (none !== null) return `- none found: ${none[1]}`
      const hit = /^(PR )?#(\d+) (?:open|closed(?: \d{4}-\d{2}-\d{2})?) "(.*)": (.*)$/.exec(line) ?? /^(PR )#(\d+) "(.*)": (.*)$/.exec(line)
      if (hit !== null) return `- ${hit[1] ?? ''}#${hit[2]}: ${hit[3]} (${hit[4]}). unjudged`
      return `- ${line}`
    })
  return `## Related\n\n${bullets.join('\n')}\n`
}

/**
 * Creates the story, links it under `parent`, then writes `## Related` from the `story related` lookup unless the body already has one. The link is its own
 * call because `gh issue create --parent` prints no URL when the link fails. A full parent, and (#4517) a `mechanical/red-check` story when an open one already names the same test file, are refused before the create.
 * `opts` rides on every call but the `story related` lookup: the hub passes `{ repo }` to file as the App, and a caller that files on the login passes none.
 */
export async function fileStory(gh: Gh, given: FileStoryInput, now: Date, opts?: GhRunOptions): Promise<FiledStory> {
  // An authored filing (`publicGuard` passed, the story file command) is refused on a leak; automated text is masked under the installed guard, and a secret still refuses it.
  const auto = given.publicGuard === undefined ? outboundGuard(given.repo) : null
  const input: FileStoryInput = auto === null ? given : { ...given, title: redactOutbound(given.title, auto), body: redactOutbound(given.body, auto), publicGuard: auto }
  if (!Number.isInteger(input.parent) || input.parent <= 0) throw new StoryFileError(`a story files under an epic: --parent needs the epic's issue number, got ${String(input.parent)}`)
  if (!DONE_WHEN.test(input.body)) throw new StoryFileError('a story body needs a "## Done when" section; nothing was created')
  const leaks = findOutboundLeaks(`${input.title}\n${input.body}`, input.publicGuard)
  if (leaks.length > 0) throw new StoryFileError(`outbound leak check blocked filing (${leaks.join(', ')}); remove credentials or private references and retry; nothing was created`)
  const held = await subIssuesHeld(gh, input.repo, input.parent, opts)
  if (held >= MAX_SUB_ISSUES) throw new StoryFileError(`epic #${input.parent} already holds ${held} sub-issues, the most GitHub links under one parent; nothing was created. File under another open epic`)
  if (input.labels?.includes(RED_CHECK_LABEL) === true) {
    const open = await openRedCheckNaming(gh, input.repo, input.body, opts)
    if (open !== null) throw new StoryFileError(`an open ${RED_CHECK_LABEL} story already names ${open.file}: ${open.url}; nothing was created`)
  }
  const superseded = input.requireOverlap === true ? await checkOverlap(gh, input, now) : []
  await ensureLabels(gh, input.repo, input.labels ?? [], opts)
  const labels = (input.labels ?? []).flatMap((label) => ['--label', label])
  const { stdout } = await gh.run(['issue', 'create', '--repo', input.repo, '--title', input.title, '--body', input.body, ...labels], opts)
  const url = findIssueUrl(stdout)
  const number = url === null ? NaN : Number(/\/issues\/(\d+)/.exec(url)?.[1])
  if (url === null || !Number.isInteger(number)) throw new Error(`gh issue create for "${input.title}" printed no issue URL (stdout: ${JSON.stringify(stdout.trim())})`)
  // The issue exists from here on, so every failure below names its URL.
  let unlinked: string | null = null
  try {
    const { id } = ChildSchema.parse(await readIssue(gh, input.repo, number, opts))
    await gh.run(['api', `repos/${input.repo}/issues/${input.parent}/sub_issues`, '-X', 'POST', '-F', `sub_issue_id=${id}`], opts)
  } catch (error) {
    unlinked = errorText(error)
  }
  let unwritten: string | null = null
  if (!RELATED.test(input.body)) {
    try {
      await writeRelated(gh, input, number, now, opts)
    } catch (error) {
      unwritten = errorText(error)
    }
  }
  const unclosed = await closeSuperseded(gh, input.repo, superseded, url, opts)
  const closeHint = unclosed.length === 0 ? '' : ` It supersedes ${unclosed.map((u) => `#${u.number} (${u.error})`).join(', ')}, which stayed open: close each with gh issue close <number> --repo ${input.repo} --reason "not planned" --comment "Superseded by ${url}".`
  const related = (unwritten === null ? '' : ` Its ## Related section was not written (${unwritten}).`) + closeHint
  if (unlinked !== null) {
    throw new StoryIncompleteError(url, `created ${url}, which has no parent: the link under #${input.parent} failed (${unlinked}). Filing again would create a second issue; link this one with: gh issue edit ${number} --repo ${input.repo} --parent <epic number>.${related}`)
  }
  if (unwritten !== null || unclosed.length > 0) throw new StoryIncompleteError(url, `created ${url} under #${input.parent}. Filing again would create a second issue.${related}`)
  return { number, url }
}

/**
 * #166: refuses the filing, before anything is created, unless every candidate the lookup returns for this draft has an `## Overlap` line. Returns the stories the
 * body supersedes. A lookup that fails, or that skips a path search, refuses too: the gate cannot pass on candidates it did not see.
 */
async function checkOverlap(gh: Gh, input: FileStoryInput, now: Date): Promise<number[]> {
  let found: Awaited<ReturnType<typeof lookupRelated>>
  try {
    found = await lookupRelated(gh, input.repo, { number: null, body: input.body, epic: input.parent }, now)
  } catch (error) {
    throw new StoryFileError(`the related-story lookup failed (${errorText(error)}), so the "## Overlap" lines cannot be checked; nothing was created. File again`)
  }
  if (found.failedSearches.length > 0) throw new StoryFileError(`the related-story search failed for ${found.failedSearches.join(', ')}, so the "## Overlap" lines cannot be checked; nothing was created. File again`)
  const missing = candidatesWithoutOverlap(input.body, found.candidates)
  if (missing.length > 0) throw new StoryFileError(`${missingOverlapMessage(missing)}; nothing was created`)
  const byNumber = new Map<number, RelatedCandidate>(found.candidates.map((c) => [c.number, c]))
  const prs = parseOverlapLines(input.body).filter((l) => l.verb === 'supersedes' && byNumber.get(l.number)?.pr === true)
  if (prs.length > 0) throw new StoryFileError(`${prs.map((l) => `#${l.number}`).join(', ')} ${prs.length === 1 ? 'is a PR' : 'are PRs'}, and a PR is not closed as not planned: write \`extends\` or \`distinct from\` for it; nothing was created`)
  return supersededNumbers(input.body)
}

/** #166: closes each superseded story as not planned with a comment linking the new story; returns the stories that would not close, with the reason. */
async function closeSuperseded(gh: Gh, repo: string, numbers: readonly number[], url: string, opts?: GhRunOptions): Promise<Array<{ number: number; error: string }>> {
  const failed: Array<{ number: number; error: string }> = []
  for (const number of numbers) {
    try {
      await gh.run(['issue', 'close', String(number), '--repo', repo, '--reason', 'not planned', '--comment', `🤖 docketship\n\nSuperseded by ${url}.`], opts)
    } catch (error) {
      failed.push({ number, error: errorText(error) })
    }
  }
  return failed
}

async function writeRelated(gh: Gh, input: FileStoryInput, number: number, now: Date, opts?: GhRunOptions): Promise<void> {
  let section: string
  try {
    section = relatedSection(await findRelated(gh, input.repo, number, now))
  } catch (error) {
    // A failed lookup does not fail the filing. The cleanup thread repairs a section like this one.
    section = `## Related\n\n- lookup failed: ${errorText(error)}\n`
  }
  const body = `${input.body.endsWith('\n') ? input.body : `${input.body}\n`}\n${section}`
  await gh.run(['api', `repos/${input.repo}/issues/${number}`, '-X', 'PATCH', '-f', `body=${body}`], opts)
}

export interface EpicSpec {
  /** The whole title, `EPIC: <Short name>: <outcome>`. A filer finds its epic by this exact title. */
  title: string
  outcome: string
  doneWhen: string
}

/** The number of the lowest open epic titled `spec.title` that has room; one is created (labels `epic` and `thread-filed`) when no open one has. */
export async function ensureEpic(gh: Gh, repo: string, spec: EpicSpec, opts?: GhRunOptions): Promise<number> {
  const listed = JSON.parse((await gh.run(['issue', 'list', '--repo', repo, '--label', 'epic', '--state', 'all', '--search', `${spec.title} in:title`, '--json', 'number,title,state', '--limit', '50'], opts)).stdout) as Array<{ number: number; title: string; state: string }>
  const open = listed.filter((issue) => issue.title === spec.title && issue.state.toLowerCase() === 'open').sort((a, b) => a.number - b.number)
  for (const { number } of open) if (await hasRoom(gh, repo, number, opts)) return number
  await gh.run(['label', 'create', 'thread-filed', '--repo', repo, '--force'], opts).catch(() => undefined)
  const guard = outboundGuard(repo) ?? {}
  const body = redactOutbound(`${spec.outcome}\n\n## Done when\n\n${spec.doneWhen}\n`, guard)
  const { stdout } = await gh.run(['issue', 'create', '--repo', repo, '--title', redactOutbound(spec.title, guard), '--body', body, '--label', 'epic', '--label', 'thread-filed'], opts)
  const number = Number(/\/issues\/(\d+)/.exec(findIssueUrl(stdout) ?? '')?.[1])
  if (!Number.isInteger(number)) throw new Error(`gh issue create for the epic "${spec.title}" printed no issue URL (stdout: ${JSON.stringify(stdout.trim())})`)
  return number
}
