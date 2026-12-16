// docketship#3257: `docketship run post <owner/repo> <number> --file <json> [--pr]` stores a thread's Run step as a comment that opens with `<!-- docketship:run {...} -->`,
// and `docketship run backfill [--apply] [--config <path>]` sends a thread-writing instruction to every needs-you card that asks the owner to run something and has no Run step yet.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseCommandArgs } from '../args.js'
import { isReadOnly, parseRunComment, parseRunJson, runCommentText } from '../../core/run-step.js'
import { stepMachineName } from '../../core/step-machine.js'
import { hubTargetOf, type HubTargetSource } from '../../config/env-file.js'
import type { GitHubPort } from '../../ports/index.js'
import { ports } from '../../ports/index.js'
import { ghPort } from '../../producer/issue-graph/fetch.js'
import { runCommand } from '../../templates/templates.js'
import { commentsOfGhOutput, issueCommentsArgs } from '../../producer/picker/issue-marker-write.js'
import { errorMessage } from '../../util/errors.js'
import { ownerName } from '../../core/owner.js'
import { appWriteGh, postRepoOf } from '../../github-app/app-write-gh.js'

const USAGE = [
  'usage: docketship run post <owner/repo> <number> --file <json>',
  '       docketship run backfill [--apply] [--config <path>]',
  '--file holds the Run step as JSON: when ({"kind":"now","sha":...} or {"kind":"after-merge","pr":...,"base":...}), where ({"repo":...} plus optional machine, ref, dir, awsProfile), command (one line) and changes (the resources it changes).',
  'A step whose changes read "read-only" is refused: the thread runs it and puts its output in the brief\'s Evidence.\n',
].join('\n')
const PAGE_SIZE = 500
const TEXT_OPS = ['answer-with-text', 'reply', 'thread-on-this']

export interface RunIo extends HubTargetSource {
  gh: Pick<GitHubPort, 'runSync'>
  out(text: string): void
  err(text: string): void
  /** Default: the ports' `fetch`. */
  fetch?: typeof fetch
}

/** A card asks the owner to run an infra step when its question or brief names one of these commands (docketship#3257 evidence: `pulumi up`, `pulumi preview`, `aws codebuild`, `aws ecs`). */
const RUN_ASK = /\b(?:pulumi\s+(?:up|preview)|aws\s+(?:codebuild|ecs)\b)/i

interface HubRow {
  repo: string
  key?: string
  presentation?: { label?: string; actions?: Array<{ op: string; disabled?: string }>; decision?: { question?: string; why?: string; run?: unknown; ownerRun?: unknown; brief?: Record<string, string>; options?: Array<{ label?: string; outcome?: string; text?: string }> } }
}

/** The instruction a backfill thread gets on a card: write the Run step, run the read-only part itself. */
export function backfillInstruction(ref: string, post: string): string {
  return [
    `This card asks ${ownerName()} to run a command (${ref}). Write it as a Run step: read the brief and the thread's last message for the exact command, where it runs and when (now at a sha, or after a PR merges into develop).`,
    'If the command only reads (`pulumi preview`, an AWS describe, list or get), run it yourself on ' + stepMachineName() + ' with the AWS profile in the brief, attach its output to the brief\'s Evidence, and post no Run step.',
    `If it changes something (\`pulumi up\`, an AWS update or start-build, a secret write), write the step as JSON and post it with \`${post} <owner/repo> <number> --file <json>\`. Do not run it.`,
  ].join(' ')
}

const isCandidate = (row: HubRow): boolean => {
  const d = row.presentation?.decision
  // docketship#284: a card that already carries a run or an owner run tells the owner what to run.
  if (d === undefined || d.run !== undefined || d.ownerRun !== undefined) return false
  // The whole card text: the label and question, why, every brief part, and each option's label, outcome and instruction.
  const options = (d.options ?? []).flatMap((o) => [o.label ?? '', o.outcome ?? '', o.text ?? ''])
  return RUN_ASK.test([row.presentation?.label ?? '', d.question ?? '', d.why ?? '', ...Object.values(d.brief ?? {}), ...options].join('\n'))
}

async function needsYouRows(base: string, token: string, fetcher: typeof fetch): Promise<HubRow[]> {
  const rows: HubRow[] = []
  for (;;) {
    const res = await fetcher(`${base}/api/rows?section=needs-you&%24limit=${PAGE_SIZE}&%24skip=${rows.length}`, { headers: { authorization: `Bearer ${token}` } })
    if (!res.ok) throw new Error(`GET /api/rows answered ${res.status}`)
    const page = ((await res.json()) as { data: HubRow[] }).data
    rows.push(...page)
    if (page.length < PAGE_SIZE) return rows
  }
}

function post(positional: string[], file: string | undefined, io: RunIo): number {
  const [repo, numberText] = positional
  if (repo === undefined || !/^[^/\s]+\/[^/\s]+$/.test(repo) || numberText === undefined || !/^\d+$/.test(numberText) || file === undefined) {
    io.err(USAGE)
    return 2
  }
  let json: unknown
  try {
    json = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    io.err(`${file} is not readable JSON: ${errorMessage(error)}\n`)
    return 2
  }
  const parsed = parseRunJson(json)
  if (!parsed.ok) {
    io.err(`the Run step is not valid: ${parsed.error}\n${USAGE}`)
    return 2
  }
  if (isReadOnly(parsed.step)) {
    io.err('a read-only step never reaches ' + ownerName() + ': run it yourself and attach its output to the brief\'s Evidence\n')
    return 2
  }
  const body = runCommentText(parsed.step)
  const comments = commentsOfGhOutput(io.gh.runSync(issueCommentsArgs(repo, Number(numberText))).stdout)
  const held = [...comments].reverse().find((c) => parseRunComment(c.body) !== null)
  if (held?.body === body) {
    io.out(`left the Run step on ${repo}#${numberText} unchanged\n`)
    return 0
  }
  if (held === undefined) io.gh.runSync(['api', '-X', 'POST', `repos/${repo}/issues/${numberText}/comments`, '-f', `body=${body}`])
  else io.gh.runSync(['api', '-X', 'PATCH', `repos/${repo}/issues/comments/${held.id}`, '-f', `body=${body}`])
  io.out(`${held === undefined ? 'posted' : 'updated'} the Run step on ${repo}#${numberText}\n`)
  return 0
}

/** Exit 0 when the run finishes (even with cards remaining), 1 when the hub cannot be read, 2 on usage. */
async function backfill(argv: string[], io: RunIo): Promise<number> {
  const parsed = parseCommandArgs(argv, { options: { apply: { type: 'boolean' } } }, io, USAGE)
  if (parsed === undefined) return 2
  const apply = parsed.values.apply === true
  const hub = hubTargetOf({ ...io, envFile: io.envFile ?? join(dirname(parsed.configPath), 'env') }, () => ports().env.all())
  if (hub === null) {
    io.err('no hub to read the cards from: set DOCKETSHIP_HUB_URL and DOCKETSHIP_API_TOKEN in the environment or the env file beside the bridge config\n')
    return 1
  }
  const base = hub.url.replace(/\/+$/, '')
  const fetcher = io.fetch ?? ports().env.fetch
  let rows: HubRow[]
  try {
    rows = await needsYouRows(base, hub.token, fetcher)
  } catch (error) {
    io.err(`the docketship hub is not readable at ${hub.url}: ${errorMessage(error)}\n`)
    return 1
  }
  const already = rows.filter((r) => r.presentation?.decision?.run !== undefined || r.presentation?.decision?.ownerRun !== undefined).length
  let converted = 0
  let remaining = 0
  for (const row of rows.filter(isCandidate)) {
    const ref = row.key ?? row.repo
    const offered = row.presentation?.actions ?? []
    // The card's own text action order (src/page/needs-page.tsx): an answer thread, a reply to the live thread, or a new thread.
    const action = TEXT_OPS.flatMap((op) => offered.filter((a) => a.op === op && a.disabled === undefined)).at(0)
    if (action === undefined || row.key === undefined) {
      remaining += 1
      io.out(`remaining ${ref}: the card takes no text (it offers ${offered.map((a) => a.op).join(', ') || 'no actions'})\n`)
      continue
    }
    if (apply) {
      const res = await fetcher(`${base}/api/rows/${encodeURIComponent(row.key)}:${action.op}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${hub.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ text: backfillInstruction(ref, runCommand()) }),
      })
      if (!res.ok) {
        remaining += 1
        io.out(`remaining ${ref}: starting the thread answered ${res.status}\n`)
        continue
      }
    }
    converted += 1
    io.out(`${apply ? 'sent the instruction to' : 'would send the instruction to'} ${ref} (${action.op})\n`)
  }
  io.out(`${rows.length} needs-you cards read\n${already} cards already carry a Run step\n${converted} ${apply ? 'converted' : 'would convert'}, ${remaining} remaining\n`)
  return 0
}

export async function runRun(argv: string[], io: RunIo): Promise<number> {
  const [sub, ...rest] = argv
  if (sub === 'backfill') return backfill(rest, io)
  if (sub !== 'post') {
    io.err(USAGE)
    return 2
  }
  const positional: string[] = []
  let file: string | undefined
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === '--file') file = rest[++i]
    else if (arg !== undefined) positional.push(arg)
  }
  return post(positional, file, io)
}

/** The `run` subcommand of `docketship`, against the real `gh` and hub. docketship#5370: `run post` writes as the App (`appWriteGh`) and asks for no token on a usage error. */
export async function runMain(argv: string[], envFile?: string): Promise<number> {
  const io: RunIo = { gh: ghPort, out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text) }
  const repo = postRepoOf(argv)
  const gh = repo === null ? ghPort : await appWriteGh(repo, ghPort, io.err, envFile)
  return gh === null ? 1 : runRun(argv, { ...io, gh })
}
