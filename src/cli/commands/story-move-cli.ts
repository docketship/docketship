// Story #168: `docketship story move <from-repo> <to-repo> <N>... [--parent <epic>] [--branch <name>] [--repo-dir <dir>]` moves open stories from one tracker to another.
// Each story's `cmd:` Done-when items run first against the target repo's `develop` (a dry run: nothing is posted); a story whose items all pass is listed and not filed.
// The rest are filed through `fileStory`, the path `story file` uses, so each gets a `## Related` list for the target repo and passes the public-repo leak masking, and a
// `## Overlap` section in the source body is kept. An `on-hold` label is copied, and created in the target repo when it lacks it. A closed story is not moved.
import { z } from 'zod'
import { ownRepoOutboundGuard } from '../../adapters/leak-denylist-live.js'
import { appWriteGhAsync } from '../../github-app/app-write-gh.js'
import { dryRunStory, realDoneCheckIo, type StoryDryRun } from '../../done-check/done-check.js'
import { ports, type GitHubPort } from '../../ports/index.js'
import { ghPort } from '../../producer/issue-graph/fetch.js'
import { ensureEpic, fileStory, setOutboundGuard, StoryIncompleteError } from '../../github-writes/story-file.js'
import { resolvePublicGuard } from './story-file-cli.js'
import { parentOf } from './story-related-cli.js'

type Gh = Pick<GitHubPort, 'run'>

/** Whether a story's Done-when already holds on the target's branch: `passed` lists the items that pass; otherwise `note` says what stopped it (empty: nothing to say). */
export type DoneOnBranch = { done: true; passed: string[] } | { done: false; note: string }

interface StoryMoveIo {
  /** Reads the source repo. */
  gh: Gh
  /** The `gh` the target repo is written with (the App's token); null files nothing. Default: `gh`. */
  writeGh?: (repo: string) => Promise<Gh | null>
  now: Date
  /** Runs story `number` of `from` against `branch` of `to`. */
  doneOn(from: string, number: number, to: string, branch: string): Promise<DoneOnBranch>
  out(text: string): void
  err(text: string): void
}

const USAGE = 'usage: docketship story move <from-repo> <to-repo> <N>... [--parent <epic number>] [--branch <name>] [--repo-dir <dir>]\n'
const REPO = /^[^/\s]+\/[^/\s]+$/
/** The labels a move copies: a held story stays held in the new tracker. */
const HOLD_LABELS = ['on-hold']
const HOLD_LABEL_COLOR = 'FBCA04'
const HOLD_LABEL_DESCRIPTION = 'Held: no thread starts this story until the label comes off'
const NO_DONE_WHEN_EPIC = '- `owner:` the owner confirms every story under this epic is done'

const IssueSchema = z.object({ number: z.number().int(), title: z.string(), body: z.string().nullable(), state: z.string(), labels: z.array(z.object({ name: z.string() })) })
const LabelsSchema = z.array(z.object({ name: z.string() }))

/** The source body for the target tracker: its `## Related` list names old-tracker issues and is dropped (`fileStory` writes a new one), and its `Epic:` line names the new epic. */
export function bodyForTarget(body: string, to: string, epic: number): string {
  const lines = body.replace(/\r\n|\r/g, '\n').split('\n')
  const kept: string[] = []
  let inRelated = false
  for (const line of lines) {
    if (/^#{2,}\s/.test(line)) inRelated = /^#{2,}\s*Related\b/i.test(line)
    if (!inRelated) kept.push(/^Epic:\s/.test(line) ? `Epic: ${to}#${epic}` : line)
  }
  return `${kept.join('\n').trimEnd()}\n`
}

/** The verdict on a dry run: done only when the story has at least one `cmd:` item, every Done-when line is a `cmd:` item, and each one passes. */
export function judgeDoneOn(run: StoryDryRun): DoneOnBranch {
  if (run.kind === 'untrusted') return { done: false, note: `the story body is not from a trusted author (${run.refs.join(', ')}), so no command ran` }
  if (run.results.length === 0) return { done: false, note: '' }
  const passing = run.results.filter((r) => r.status === 'pass')
  const hasOtherLines = run.journeys > 0 || run.ownerOpen.length > 0 || run.bodies.some((body) => /^\s*[-*]\s*(?:\[[ xX]\]\s*)?`?(?:test|owner|journey):/im.test(body))
  if (passing.length === run.results.length && !hasOtherLines) return { done: true, passed: passing.map((r) => r.item.text) }
  return { done: false, note: `${passing.length} of ${run.results.length} cmd: items pass` }
}

export async function runStoryMove(argv: string[], io: StoryMoveIo): Promise<number> {
  const [from, to, ...rest] = argv
  const numbers: number[] = []
  let parent: number | undefined
  let branch = 'develop'
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] ?? ''
    if (arg === '--parent' || arg === '--branch') {
      const value = rest[++i]
      if (value === undefined || (arg === '--parent' && !/^#?\d+$/.test(value))) return usage(io)
      if (arg === '--parent') parent = Number(value.replace('#', ''))
      else branch = value
    } else if (/^#?\d+$/.test(arg)) numbers.push(Number(arg.replace('#', '')))
    else return usage(io)
  }
  if (from === undefined || to === undefined || !REPO.test(from) || !REPO.test(to) || numbers.length === 0) return usage(io)
  const target = io.writeGh === undefined ? io.gh : await io.writeGh(to)
  if (target === null) {
    io.err('story move failed: no App token for the target repo, so nothing was created\n')
    return 1
  }
  const epics = new Map<number, number>()
  let failed = false
  for (const number of numbers) {
    try {
      await moveOne({ from, to, number, branch, parent, epics }, target, io)
    } catch (error) {
      failed = true
      io.err(`#${number} not moved: ${error instanceof Error ? error.message : String(error)}\n`)
    }
  }
  return failed ? 1 : 0
}

function usage(io: Pick<StoryMoveIo, 'err'>): number {
  io.err(USAGE)
  return 2
}

interface Move {
  from: string
  to: string
  number: number
  branch: string
  parent: number | undefined
  /** The target epic for each source epic already resolved in this run. */
  epics: Map<number, number>
}

async function moveOne(move: Move, target: Gh, io: StoryMoveIo): Promise<void> {
  const { from, to, number, branch } = move
  const story = IssueSchema.parse(JSON.parse((await io.gh.run(['api', `repos/${from}/issues/${number}`])).stdout))
  if (story.state.toLowerCase() !== 'open') {
    io.out(`#${number} is closed: not moved\n`)
    return
  }
  const verdict = await io.doneOn(from, number, to, branch)
  if (verdict.done) {
    io.out(`#${number} looks done on ${branch} (${verdict.passed.join('; ')}): not filed\n`)
    return
  }
  const epic = move.parent ?? (await targetEpic(move, target, io))
  const hold = HOLD_LABELS.filter((label) => story.labels.some((l) => l.name === label))
  if (hold.length > 0) await ensureLabels(target, to, hold)
  try {
    const filed = await fileStory(target, { repo: to, parent: epic, title: story.title, body: bodyForTarget(story.body ?? '', to, epic), labels: hold }, io.now)
    io.out(`#${number} filed: ${filed.url}${verdict.note === '' ? '' : ` (${verdict.note} on ${branch})`}\n`)
  } catch (error) {
    // The issue exists, so its URL goes to stdout as `story file` does.
    if (error instanceof StoryIncompleteError) io.out(`#${number} filed incomplete: ${error.url}\n`)
    throw error
  }
}

/** The epic in `to` that matches story's epic in `from` by title, created when the target has none. */
async function targetEpic(move: Move, target: Gh, io: StoryMoveIo): Promise<number> {
  const { from, to, number, epics } = move
  const sourceEpic = await parentOf(from, number, io.gh)
  if (sourceEpic === null) throw new Error(`it has no parent epic in ${from}; pass --parent <epic number> for ${to}`)
  const held = epics.get(sourceEpic)
  if (held !== undefined) return held
  const epic = IssueSchema.parse(JSON.parse((await io.gh.run(['api', `repos/${from}/issues/${sourceEpic}`])).stdout))
  const [outcome = '', ...afterDoneWhen] = (epic.body ?? '').split(/^#{2,}\s*Done when\b.*$/im)
  const doneWhen = afterDoneWhen.join('').trim()
  const resolved = await ensureEpic(target, to, { title: epic.title, outcome: outcome.trim(), doneWhen: doneWhen === '' ? NO_DONE_WHEN_EPIC : doneWhen })
  epics.set(sourceEpic, resolved)
  return resolved
}

/** Creates each of `labels` in `repo` that it lacks, and never overwrites one it has. */
async function ensureLabels(gh: Gh, repo: string, labels: readonly string[]): Promise<void> {
  const have = LabelsSchema.parse(JSON.parse((await gh.run(['label', 'list', '--repo', repo, '--json', 'name', '--limit', '500'])).stdout || '[]')).map((l) => l.name)
  for (const label of labels.filter((l) => !have.includes(l))) {
    await gh.run(['label', 'create', label, '--repo', repo, '--color', HOLD_LABEL_COLOR, '--description', HOLD_LABEL_DESCRIPTION])
  }
}

/** The `story move` subcommand, against the real `gh`: it files as the App, and it masks private terms for a public target repo. */
export async function storyMoveMain(argv: string[], envFile?: string): Promise<number> {
  const dirAt = argv.indexOf('--repo-dir')
  const repoDir = (dirAt === -1 ? undefined : argv[dirAt + 1]) ?? process.cwd()
  const args = dirAt === -1 ? argv : argv.filter((_, i) => i !== dirAt && i !== dirAt + 1)
  const err = (text: string): void => void process.stderr.write(text)
  const to = args[1]
  if (to !== undefined && REPO.test(to)) {
    const guard = await resolvePublicGuard(to)
    setOutboundGuard((repo) => (repo.toLowerCase() === to.toLowerCase() ? guard : ownRepoOutboundGuard(repo)))
  }
  const doneIo = realDoneCheckIo(repoDir)
  return runStoryMove(args, {
    gh: ghPort,
    writeGh: (repo) => appWriteGhAsync(repo, ghPort, err, envFile),
    now: new Date(ports().clock.now()),
    doneOn: async (from, number, target, branch) => {
      const sha = (await ghPort.run(['api', `repos/${target}/commits/${branch}`, '--jq', '.sha'])).stdout.trim()
      return judgeDoneOn(await dryRunStory(doneIo, { repo: from, number }, sha))
    },
    out: (text) => void process.stdout.write(text),
    err,
  })
}
