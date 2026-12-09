// docketship#3189: `docketship brief post <owner/repo> <number> --file <path> [--pr] [--head <sha>]`. A thread that parks, and a review thread that reports,
// store their `## For the owner` block as a comment opening with `<!-- docketship:brief {"head":"<sha>"} -->`. The hub reads the newest one for the row.
import { readFileSync } from 'node:fs'
import { BRIEF_PARTS, briefCommentText, parseOwnerBrief } from '../../core/brief.js'
import { checkBrief } from '../../core/brief-check.js'
import type { GitHubPort } from '../../ports/index.js'
import { ghPort } from '../../producer/issue-graph/fetch.js'
import { planBriefWrite } from '../../producer/common/brief-write.js'
import { commentsOfGhOutput, issueCommentsArgs } from '../../producer/picker/issue-marker-write.js'
import { ownerName } from '../../core/owner.js'
import { appWriteGh, postRepoOf } from '../../github-app/app-write-gh.js'

export interface BriefIo {
  gh: Pick<GitHubPort, 'runSync'>
  out(text: string): void
  err(text: string): void
}

const usage = (): string => 'usage: docketship brief post <owner/repo> <number> --file <path> [--pr] [--head <sha>]\n--file holds the thread\'s `## For the owner` block: What, Why ' + ownerName() + ', Evidence, Recommendation and Options, each on its own line, with the Options also as a `<!-- docketship:questions [...] -->` comment (AskUserQuestion\'s `questions` array)\n--pr posts on the PR and stamps the PR\'s current head sha; --head names the sha instead of asking GitHub\nWithout --pr the comment goes on the issue and names no head, so it never goes stale\nAn existing brief comment is edited in place; one with 10 or more comments after it is deleted and posted again, so it stays inside the last 20 comments the hub reads\n'

export function runBrief(argv: string[], io: BriefIo): number {
  const [sub, ...rest] = argv
  if (sub !== 'post') {
    io.err(usage())
    return 2
  }
  const positional: string[] = []
  let file: string | undefined
  let head: string | undefined
  let pr = false
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === '--pr') pr = true
    else if (arg === '--file') file = rest[++i]
    else if (arg === '--head') head = rest[++i]
    else if (arg !== undefined) positional.push(arg)
  }
  const [repo, numberText] = positional
  if (repo === undefined || !/^[^/\s]+\/[^/\s]+$/.test(repo) || numberText === undefined || !/^\d+$/.test(numberText) || file === undefined) {
    io.err(usage())
    return 2
  }
  const block = readFileSync(file, 'utf8')
  const parts = parseOwnerBrief(block)
  const missing = parts === null ? [...BRIEF_PARTS] : BRIEF_PARTS.filter((part) => parts[part] === '')
  if (missing.length > 0) {
    io.err(`the brief is missing: ${missing.join(', ')}\n${usage()}`)
    return 2
  }
  const problems = checkBrief(block)
  if (problems.length > 0) {
    io.err(`the brief breaks ${problems.length === 1 ? 'a rule' : 'rules'}:\n${problems.map((p) => `- ${p}`).join('\n')}\n`)
    return 2
  }
  const sha = pr ? head ?? io.gh.runSync(['pr', 'view', numberText, '--repo', repo, '--json', 'headRefOid', '--jq', '.headRefOid']).stdout.trim() : null
  if (pr && (sha === null || sha === '')) {
    io.err(`GitHub returned no head sha for ${repo}#${numberText}\n`)
    return 1
  }
  const write = planBriefWrite(commentsOfGhOutput(io.gh.runSync(issueCommentsArgs(repo, Number(numberText))).stdout), briefCommentText(sha, block))
  const create = ['api', '-X', 'POST', `repos/${repo}/issues/${numberText}/comments`, '-f', `body=${write.text}`]
  // A repost posts the new comment before it deletes the old one, so a failure between the two leaves two briefs and the newest wins.
  if (write.kind === 'create') io.gh.runSync(create)
  else if (write.kind === 'update') io.gh.runSync(['api', '-X', 'PATCH', `repos/${repo}/issues/comments/${write.id}`, '-f', `body=${write.text}`])
  else if (write.kind === 'repost') {
    io.gh.runSync(create)
    io.gh.runSync(['api', '-X', 'DELETE', `repos/${repo}/issues/comments/${write.deleteId}`])
  }
  const verb = { create: 'posted', update: 'updated', repost: 'reposted', noop: 'left unchanged' }[write.kind]
  io.out(`${verb} the brief on ${repo}#${numberText}${sha === null ? '' : ` at ${sha.slice(0, 7)}`}\n`)
  return 0
}

/** The `brief` subcommand of `docketship`, against the real `gh`. docketship#5370: `brief post` writes as the App (`appWriteGh`) and asks for no token on a usage error. */
export async function briefMain(argv: string[], envFile?: string): Promise<number> {
  if (argv[0] === 'backfill') return import('./brief-backfill-cli.js').then((m) => m.briefBackfillMain(argv.slice(1)))
  if (argv[0] === 'unbound') return import('./brief-unbound-cli.js').then((m) => m.briefUnboundMain(argv.slice(1)))
  if (argv[0] === 'answer') return import('./brief-answer-cli.js').then((m) => m.briefAnswerMain(argv.slice(1)))
  if (argv[0] === 'rewrite') return import('./brief-rewrite-cli.js').then((m) => m.briefRewriteMain(argv.slice(1)))
  const io: BriefIo = { gh: ghPort, out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text) }
  const repo = postRepoOf(argv)
  const gh = repo === null ? ghPort : await appWriteGh(repo, ghPort, io.err, envFile)
  return gh === null ? 1 : runBrief(argv, { ...io, gh })
}
