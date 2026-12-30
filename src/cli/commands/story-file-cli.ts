// Story #4312: `docketship story file <owner/repo> --parent <epic> --title <t> --body-file <f> [--label <l>]...` files a story through `fileStory`: a sub-issue of
// its epic with a `## Related` section written before the URL prints. With no `--parent`, a full epic, a body with no `## Done when`, or (#4517) `--label mechanical/red-check`
// and an open red-check story already naming a test file the body names, it exits non-zero and creates nothing. A failure after the issue exists exits non-zero and still prints its URL.
import { readFileSync } from 'node:fs'
import { readLocalLeakDenylist } from '../../adapters/leak-denylist-live.js'
import type { OutboundLeakOptions } from '../../core/outbound-leak.js'
import { appWriteGhAsync } from '../../github-app/app-write-gh.js'
import { ports, type GitHubPort } from '../../ports/index.js'
import { ghPort } from '../../producer/issue-graph/fetch.js'
import { fileStory, StoryFileError, StoryIncompleteError } from '../../github-writes/story-file.js'

interface StoryFileIo {
  gh: Pick<GitHubPort, 'run'>
  /** docketship#5371: the `gh` the story is filed with, so its issue, link and `## Related` write carry the App token; null files nothing. Default: `gh`. */
  writeGh?: (repo: string) => Promise<Pick<GitHubPort, 'run'> | null>
  now: Date
  readFile(path: string): string
  /** Resolves whether outbound public-repo leak rules and local denylist apply to `repo`. */
  publicGuard?: (repo: string) => Promise<OutboundLeakOptions>
  out(text: string): void
  err(text: string): void
}

const USAGE = 'usage: docketship story file <owner/repo> --parent <epic number> --title <title> --body-file <path> [--label <label>]...\n'

export async function runStoryFile(argv: string[], io: StoryFileIo): Promise<number> {
  const [repo, ...rest] = argv
  let parent: string | undefined
  let title: string | undefined
  let bodyFile: string | undefined
  const labels: string[] = []
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i]
    const value = rest[i + 1]
    if (value === undefined) break
    if (flag === '--parent') parent = value
    else if (flag === '--title') title = value
    else if (flag === '--body-file') bodyFile = value
    else if (flag === '--label') labels.push(value)
    else {
      io.err(`unknown argument ${String(flag)}\n${USAGE}`)
      return 2
    }
  }
  if (repo === undefined || !/^[^/\s]+\/[^/\s]+$/.test(repo) || title === undefined || bodyFile === undefined || rest.length % 2 !== 0) {
    io.err(USAGE)
    return 2
  }
  if (parent === undefined) {
    io.err(`a story files under an epic: pass --parent <epic number>; nothing was created\n${USAGE}`)
    return 2
  }
  const epic = /^#?(\d+)$/.exec(parent)
  const gh = io.writeGh === undefined ? io.gh : await io.writeGh(repo)
  if (gh === null) {
    io.err('story file failed: no App token, so nothing was created\n')
    return 1
  }
  try {
    const publicGuard = io.publicGuard === undefined ? undefined : await io.publicGuard(repo)
    const filed = await fileStory(gh, { repo, parent: epic === null ? NaN : Number(epic[1]), title, body: io.readFile(bodyFile), labels, requireOverlap: true, ...(publicGuard === undefined ? {} : { publicGuard }) }, io.now)
    io.out(`${filed.url}\n`)
    return 0
  } catch (error) {
    // docketship#4590: the issue exists, so its URL goes to stdout as on success.
    if (error instanceof StoryIncompleteError) io.out(`${error.url}\n`)
    io.err(`${error instanceof StoryFileError ? '' : 'story file failed: '}${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

/**
 * Whether the public-repo leak rules apply to `repo`. Only a `.private` read that prints `true` makes the repo private: a failed read (an expired or
 * rate-limited `gh`) or any other output leaves the rules on, because the App token that files the story is a different credential and can still post.
 */
export async function resolvePublicGuard(repo: string, gh: Pick<GitHubPort, 'run'> = ghPort): Promise<OutboundLeakOptions> {
  const denylist = readLocalLeakDenylist()
  try {
    const { stdout } = await gh.run(['api', `repos/${repo}`, '--jq', '.private'])
    return { isPublic: stdout.trim() !== 'true', denylist }
  } catch {
    return { isPublic: true, denylist }
  }
}

/** The `story file` subcommand. docketship#5371: it files as the App (`appWriteGhAsync`). */
export function storyFileMain(argv: string[], envFile?: string): Promise<number> {
  const err = (text: string): void => void process.stderr.write(text)
  return runStoryFile(argv, { gh: ghPort, writeGh: (repo) => appWriteGhAsync(repo, ghPort, err, envFile), publicGuard: resolvePublicGuard, now: new Date(ports().clock.now()), readFile: (path) => readFileSync(path, 'utf8'), out: (t) => process.stdout.write(t), err })
}
