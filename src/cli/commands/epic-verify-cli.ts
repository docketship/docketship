// INBOX-9 (reqts/inbox-9-epic-states.md, "Verify"): `docketship epic-verify <owner/repo> <number> --evidence <file>`.
import { readFileSync } from 'node:fs'
import { appWriteGh } from '../../github-app/app-write-gh.js'
import type { GitHubPort } from '../../ports/index.js'
import { ghPort } from '../../producer/issue-graph/fetch.js'
import { setStoryStatus } from '../../producer/picker/issue-marker-write.js'
import { ports } from '../../ports/index.js'
import { runFixClear } from './fix-clear-cli.js'

import { errorMessage } from '../../util/errors.js'
export interface EpicVerifyIo {
  gh: Pick<GitHubPort, 'runSync'>
  out(text: string): void
  err(text: string): void
  /** The clock `confirmedAt` is stamped from; absent means the system clock. */
  now?(): Date
  /** docketship#2885: the result of `docketship fix-clear <repo>`, run by `epicVerifyMain` when `--fix-clear <repo>` is passed. Its output replaces the day-half `owner:` line of the evidence. */
  fixClear?: { code: number; output: string }
}

const USAGE = 'usage: docketship epic-verify <owner/repo> <number> --evidence <file> [--fix-clear <owner/repo>]\n'
/** docketship#2885: the day-half line of epic #1602's `## Done when`, however its tag reads (`owner:`, `James:`, `cmd:`) and whether or not it is checked. */
const DAY_LINE = /^(\s*)- \[[ xX]\]\s*`?(?:owner|James|cmd):`?\s*on a day with 20 or more develop merges\b/
const CHECKLIST_LINE = /^\s*- \[([ xX])\]/
/** An unchecked line whose item is an owner Done-when item, written `owner:` or `James:`, bare or in backticks. #687. */
const UNCHECKED_JAMES_LINE = /^\s*- \[ \]\s*(`?)(?:owner|James):\1\s*(.*)$/

/**
 * docketship#2885: the evidence's day-half line becomes a `cmd:` item checked from `fix-clear`'s own result: `- [x]` only when it exited 0 on a
 * qualifying day (its last line is `fix-clear: clear on ...`), `- [ ]` otherwise. Its output follows as an indented block, so the comment holds the evidence.
 */
function withFixClear(evidence: string, repo: string, result: { code: number; output: string }): string {
  const cleared = result.code === 0 && /^fix-clear: clear on a \d+-merge day$/m.test(result.output)
  const body = result.output.trimEnd().split('\n').map((line) => `    ${line}`)
  return evidence
    .split('\n')
    .flatMap((line) => {
      const day = DAY_LINE.exec(line)
      if (day === null) return [line]
      return [`${day[1] ?? ''}- [${cleared ? 'x' : ' '}] \`cmd:\` docketship fix-clear ${repo} (exit ${result.code})`, ...body]
    })
    .join('\n')
}

/** A valid command line with its evidence read. */
interface VerifyRequest {
  repo: string
  number: number
  evidence: string
}

/** The request `argv` names, or the exit code of a usage error or an unreadable evidence file, which `io.err` explains. Calls no `gh`. */
function readEpicVerify(argv: string[], io: EpicVerifyIo): VerifyRequest | number {
  const rest: string[] = []
  let evidencePath: string | undefined
  let fixClearRepo: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === undefined) continue
    if (arg === '--evidence') {
      evidencePath = argv[i + 1]
      i++
      continue
    }
    if (arg === '--fix-clear') {
      fixClearRepo = argv[i + 1]
      i++
      continue
    }
    rest.push(arg)
  }
  const [repo, numberText] = rest
  if (repo === undefined || !/^[^/\s]+\/[^/\s]+$/.test(repo) || numberText === undefined || !/^\d+$/.test(numberText) || evidencePath === undefined) {
    io.err(USAGE)
    return 2
  }
  let evidence: string
  try {
    evidence = readFileSync(evidencePath, 'utf8')
  } catch (error) {
    io.err(`cannot read evidence file ${evidencePath}: ${errorMessage(error)}\n`)
    return 1
  }
  if (fixClearRepo !== undefined && (!/^[^/\s]+\/[^/\s]+$/.test(fixClearRepo) || io.fixClear === undefined)) {
    io.err(USAGE)
    return 2
  }
  if (fixClearRepo !== undefined && io.fixClear !== undefined) evidence = withFixClear(evidence, fixClearRepo, io.fixClear)
  return { repo, number: Number(numberText), evidence }
}

function settleEpic({ repo, number, evidence }: VerifyRequest, io: EpicVerifyIo): number {
  const checks = evidence.split('\n').flatMap((line) => CHECKLIST_LINE.exec(line)?.[1] ?? [])
  const verified = checks.length > 0 && checks.every((mark) => mark !== ' ')
  io.gh.runSync(['issue', 'comment', String(number), '--repo', repo, '--body', evidence])
  if (verified) {
    io.gh.runSync(['issue', 'close', String(number), '--repo', repo, '--reason', 'completed'])
    setStoryStatus(repo, number, { status: 'done' }, io.gh)
    io.out(`epic #${number} verified: closed as completed\n`)
    return 0
  }
  const unchecked = evidence.split('\n').filter((line) => CHECKLIST_LINE.exec(line)?.[1] === ' ')
  const jamesItems = unchecked.flatMap((line) => UNCHECKED_JAMES_LINE.exec(line)?.[2] ?? [])
  const first = jamesItems[0]
  if (unchecked.length > 0 && jamesItems.length === unchecked.length && first !== undefined) {
    const item = first.split(/:\s/)[0]?.trim() ?? first
    setStoryStatus(repo, number, { status: 'needs-input', reason: `James: ${item}`, confirmedAt: (io.now?.() ?? new Date(ports().clock.now())).toISOString().replace(/\.\d{3}Z$/, 'Z') }, io.gh)
    io.out(`epic #${number} not verified: ${jamesItems.length} James: item${jamesItems.length === 1 ? '' : 's'} unchecked, left open as needs-input\n`)
    return 0
  }
  setStoryStatus(repo, number, { status: 'active', confirmedAt: (io.now?.() ?? new Date(ports().clock.now())).toISOString().replace(/\.\d{3}Z$/, 'Z') }, io.gh)
  io.out(`epic #${number} not verified: ${checks.filter((mark) => mark === ' ').length} unchecked, left open as active\n`)
  return 0
}

export function runEpicVerify(argv: string[], io: EpicVerifyIo): number {
  const request = readEpicVerify(argv, io)
  return typeof request === 'number' ? request : settleEpic(request, io)
}

/** The `epic-verify` subcommand of `docketship`, against the real `gh`. docketship#5134: it writes as the App (`appWriteGh`). */
export async function epicVerifyMain(argv: string[], envFile?: string): Promise<number> {
  const at = argv.indexOf('--fix-clear')
  const fixClearRepo = at >= 0 ? argv[at + 1] : undefined
  let fixClear: EpicVerifyIo['fixClear']
  if (fixClearRepo !== undefined) {
    const lines: string[] = []
    const code = await runFixClear([fixClearRepo], { gh: ghPort, out: (text) => void lines.push(text), err: (text) => void lines.push(text) })
    fixClear = { code, output: lines.join('') }
  }
  const io: EpicVerifyIo = { gh: ghPort, out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text), ...(fixClear === undefined ? {} : { fixClear }) }
  const request = readEpicVerify(argv, io)
  if (typeof request === 'number') return request
  const gh = await appWriteGh(request.repo, ghPort, io.err, envFile)
  return gh === null ? 1 : settleEpic(request, { ...io, gh })
}
