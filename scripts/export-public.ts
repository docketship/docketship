#!/usr/bin/env node
/**
 * scripts/export-public.ts
 *
 * #3310: `node scripts/export-public.ts <tag|HEAD> [--repo <dir>] [--dry-run] [--list] [--out <dir>] [--denylist <file>] [--remote <url>]`
 * copies the paths `.public-paths` lists (a `!path` line excludes one) from <tag> into a temp dir, drops the private workflows and
 * release config, runs scripts/leak-scan.ts over the copy (any finding fails), then pushes one commit authored `Docketship Release`
 * to `--remote`'s `main`, plus the same tag. A later tag adds one more commit on top of the public `main`.
 *   exit 0: exported (or `--dry-run` found 0 findings); exit 1: the leak scan found something; exit 2: usage, git or read error.
 * `--dry-run` prints `N files` and the leak-scan report and pushes nothing; `--list` also prints `file <path>` per copied file;
 * `--out <dir>` keeps the copy in <dir> (empty or absent) instead of a temp dir. The denylist is `--denylist <file>`, or the text in
 * `$DOCKETSHIP_EXPORT_DENYLIST` when the flag is absent (the workflow passes the repo secret that way). The remote is `--remote`,
 * or `$DOCKETSHIP_PUBLIC_REMOTE`. Node strips the types itself, so this file sticks to erasable TS syntax and node: builtins.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'

const PATHS_FILE = '.public-paths'
const RELEASE_AUTHOR = { name: 'Docketship Release', email: 'release@example.com' }
/** Never exported, whatever `.public-paths` lists: the private workflows and release config. */
const ALWAYS_DROPPED = ['.github/workflows', '.release-it.cjs', '.pipecraftrc']

class ExportError extends Error {}

function run(cmd: string, args: string[], opts: { cwd?: string; input?: Buffer; env?: NodeJS.ProcessEnv } = {}): Buffer {
  const out = spawnSync(cmd, args, { cwd: opts.cwd, input: opts.input, env: opts.env ?? process.env, maxBuffer: 256 * 1024 * 1024 })
  if (out.error !== undefined || out.status !== 0) {
    const detail = out.error?.message ?? out.stderr.toString().trim().split('\n').at(-1)
    throw new ExportError(`${cmd} ${args.slice(0, 2).join(' ')} failed: ${detail}`)
  }
  return out.stdout
}

/** The `.public-paths` lines as `{ includes, excludes }`, read from the tag, so a later edit to the working tree does not change an export. */
export function parsePublicPaths(text: string): { includes: string[]; excludes: string[] } {
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#'))
  return { includes: lines.filter((l) => !l.startsWith('!')), excludes: lines.filter((l) => l.startsWith('!')).map((l) => l.slice(1)) }
}

function* walkFiles(dir: string, base = dir): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) yield* walkFiles(full, base)
    else yield full.slice(base.length + 1).split(sep).join('/')
  }
}

/** Extracts the listed paths of `tag` into `out` and removes the always-dropped ones. Throws naming a listed path the tag lacks. */
export function copyPaths(repo: string, tag: string, out: string): string[] {
  const listed = run('git', ['show', `${tag}:${PATHS_FILE}`], { cwd: repo }).toString()
  const { includes, excludes } = parsePublicPaths(listed)
  const tracked = new Set(run('git', ['ls-tree', '-r', '--name-only', '-z', tag], { cwd: repo }).toString().split('\0').filter(Boolean))
  for (const path of includes) {
    const hit = path.endsWith('/') ? [...tracked].some((t) => t.startsWith(path)) : tracked.has(path)
    if (!hit) throw new ExportError(`${PATHS_FILE} lists ${path}, which ${tag} does not hold`)
  }
  const specs = [...includes.map((p) => p.replace(/\/$/, '')), ...excludes.map((p) => `:(exclude)${p.replace(/\/$/, '')}`)]
  const archive = run('git', ['archive', '--format=tar', tag, '--', ...specs], { cwd: repo })
  mkdirSync(out, { recursive: true })
  run('tar', ['-x', '-C', out], { input: archive })
  for (const dropped of ALWAYS_DROPPED) rmSync(join(out, dropped), { recursive: true, force: true })
  return [...walkFiles(out)]
}

/** One commit on top of the remote's `main` (none yet: the first commit), authored `Docketship Release`, tagged `tag`, pushed. */
function publish(out: string, remote: string, tag: string): void {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_AUTHOR_NAME: RELEASE_AUTHOR.name, GIT_AUTHOR_EMAIL: RELEASE_AUTHOR.email, GIT_COMMITTER_NAME: RELEASE_AUTHOR.name, GIT_COMMITTER_EMAIL: RELEASE_AUTHOR.email }
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  const git = (...args: string[]) => run('git', args, { cwd: out, env })
  git('init', '-q', '-b', 'main')
  git('remote', 'add', 'origin', remote)
  const heads = git('ls-remote', '--heads', 'origin', 'main').toString().trim()
  if (heads !== '') {
    git('fetch', '-q', '--depth', '1', 'origin', 'main')
    git('reset', '-q', '--soft', 'FETCH_HEAD')
  }
  git('add', '-A')
  git('commit', '-q', '-m', `release ${tag}`)
  git('tag', tag)
  git('push', '-q', 'origin', 'main', `refs/tags/${tag}`)
}

function main(argv: string[]): number {
  let values: ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>['values']
  let positionals: string[]
  try {
    ;({ values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true }))
  } catch (err) {
    console.error(`export-public: ${(err as Error).message}`)
    return 2
  }
  const [tag] = positionals
  if (tag === undefined || positionals.length !== 1) {
    console.error('usage: export-public.ts <tag|HEAD> [--repo <dir>] [--dry-run] [--list] [--out <dir>] [--denylist <file>] [--remote <url>]')
    return 2
  }
  const dryRun = values['dry-run'] === true
  const remote = values.remote ?? process.env.DOCKETSHIP_PUBLIC_REMOTE
  if (!dryRun && remote === undefined) {
    console.error('export-public: pass --remote <url> or set DOCKETSHIP_PUBLIC_REMOTE, or pass --dry-run')
    return 2
  }
  const work = values.out === undefined ? mkdtempSync(join(tmpdir(), 'export-public-')) : resolve(values.out)
  const scratch = mkdtempSync(join(tmpdir(), 'export-public-deny-'))
  try {
    if (values.out !== undefined && existsSync(work) && readdirSync(work).length > 0) throw new ExportError(`--out ${values.out} is not empty`)
    const repo = resolve(values.repo ?? '.')
    const files = copyPaths(repo, tag, work)
    if (values.list === true) for (const f of files) console.log(`file ${f}`)
    console.log(`${files.length} files`)

    const scanArgs = [join(import.meta.dirname, 'leak-scan.ts'), work]
    const denylistText = values.denylist === undefined ? process.env.DOCKETSHIP_EXPORT_DENYLIST : undefined
    if (values.denylist !== undefined) scanArgs.push('--denylist', resolve(values.denylist))
    else if (denylistText !== undefined && denylistText !== '') {
      const file = join(scratch, 'denylist.txt')
      writeFileSync(file, denylistText)
      scanArgs.push('--denylist', file)
    }
    const scan = spawnSync(process.execPath, scanArgs, { encoding: 'utf8' })
    process.stdout.write(scan.stdout)
    if (scan.status === 1) return 1
    if (scan.status !== 0) throw new ExportError(`leak-scan failed: ${scan.stderr.trim()}`)
    if (!dryRun) {
      publish(work, remote!, tag === 'HEAD' ? run('git', ['describe', '--tags', '--exact-match', 'HEAD'], { cwd: repo }).toString().trim() : tag)
      console.log(`pushed ${tag} to the public repo`)
    }
    return 0
  } catch (err) {
    if (!(err instanceof ExportError)) throw err
    console.error(`export-public: ${err.message}`)
    return 2
  } finally {
    rmSync(scratch, { recursive: true, force: true })
    if (values.out === undefined) rmSync(work, { recursive: true, force: true })
  }
}

const OPTIONS = {
  repo: { type: 'string' },
  'dry-run': { type: 'boolean' },
  list: { type: 'boolean' },
  out: { type: 'string' },
  denylist: { type: 'string' },
  remote: { type: 'string' },
} as const

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) process.exitCode = main(process.argv.slice(2))
