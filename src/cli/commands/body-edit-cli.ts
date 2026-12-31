// #427: `docketship body-edit <owner/repo> <number> (--append-file <path> | --replace <old> --with <new>)` edits an issue or PR body by one named change.
// It re-reads the body right before it writes and keeps any edit another writer made after the first read (src/github-writes/body-edit.ts).
import { readFileSync } from 'node:fs'
import { appWriteGhAsync } from '../../github-app/app-write-gh.js'
import { BodyEditError, editBody, type BodyChange } from '../../github-writes/body-edit.js'
import type { GitHubPort } from '../../ports/index.js'
import { ghPort } from '../../producer/issue-graph/fetch.js'
import { errorMessage } from '../../util/errors.js'

interface BodyEditIo {
  gh: Pick<GitHubPort, 'run'>
  /** The `gh` the edit reads and writes with, so the write carries the App token; null edits nothing. Default: `gh`. */
  writeGh?: (repo: string) => Promise<Pick<GitHubPort, 'run'> | null>
  readFile(path: string): string
  out(text: string): void
  err(text: string): void
}

const USAGE = `usage: docketship body-edit <owner/repo> <number> --append-file <path> | --replace <old> --with <new>
--append-file appends the file's text as a block after the body
--replace swaps the one exact string <old> (it must appear once) for <new>
The command re-reads the body right before it writes, keeps any edit made since its first read, and tries up to 3 times.\n`

interface Request {
  repo: string
  number: number
  change: BodyChange
}

/** The request `argv` names, or null for a usage error. */
function readRequest(argv: string[], io: Pick<BodyEditIo, 'readFile'>): Request | null {
  const [repo, numberText, ...rest] = argv
  if (repo === undefined || !/^[^/\s]+\/[^/\s]+$/.test(repo) || numberText === undefined || !/^\d+$/.test(numberText)) return null
  let appendFile: string | undefined
  let from: string | undefined
  let to: string | undefined
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i]
    const value = rest[i + 1]
    if (value === undefined) return null
    if (flag === '--append-file' && appendFile === undefined) appendFile = value
    else if (flag === '--replace' && from === undefined) from = value
    else if (flag === '--with' && to === undefined) to = value
    else return null
  }
  const number = Number(numberText)
  if (appendFile !== undefined && from === undefined && to === undefined) return { repo, number, change: { kind: 'append', block: io.readFile(appendFile) } }
  if (appendFile === undefined && from !== undefined && to !== undefined) return { repo, number, change: { kind: 'replace', from, to } }
  return null
}

export async function runBodyEdit(argv: string[], io: BodyEditIo): Promise<number> {
  const request = readRequest(argv, io)
  if (request === null) {
    io.err(USAGE)
    return 2
  }
  const gh = io.writeGh === undefined ? io.gh : await io.writeGh(request.repo)
  if (gh === null) {
    io.err('body-edit failed: no App token, so nothing was written\n')
    return 1
  }
  try {
    const edited = await editBody(gh, request)
    io.out(`${edited.url}\n`)
    return 0
  } catch (error) {
    io.err(`${error instanceof BodyEditError ? '' : `body-edit ${request.repo}#${request.number} failed: `}${errorMessage(error)}\n`)
    return 1
  }
}

/** The `body-edit` subcommand. It reads and writes as the App (`appWriteGhAsync`), like `story file`. */
export function bodyEditMain(argv: string[], envFile?: string): Promise<number> {
  const err = (text: string): void => void process.stderr.write(text)
  return runBodyEdit(argv, { gh: ghPort, writeGh: (repo) => appWriteGhAsync(repo, ghPort, err, envFile), readFile: (path) => readFileSync(path, 'utf8'), out: (t) => process.stdout.write(t), err })
}
