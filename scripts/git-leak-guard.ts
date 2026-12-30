#!/usr/bin/env node
/**
 * scripts/git-leak-guard.ts
 *
 * Pre-commit (`--staged`) and pre-push (`--push <range>`) guard that blocks secrets,
 * private paths, forbidden file shapes, personal commit emails, and local denylist terms
 * from ever entering git history.
 *
 * Reads an optional local denylist (never committed) at:
 *   $DOCKETSHIP_LEAK_DENYLIST  or  ~/.config/docketship/leak-denylist.txt
 *
 * Node strips types directly (erasable TS syntax + node: builtins only).
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { emailHitsDenylist, parseDenylist } from '../src/core/leak-denylist.ts'

const FORBIDDEN_PATHS: Array<{ rule: string; re: RegExp }> = [
  { rule: 'forbidden-sqlite', re: /\.(?:sqlite|sqlite3|db)(?:-(?:wal|shm|journal))?$/i },
  { rule: 'forbidden-key', re: /\.(?:pem|key|p12|pfx)$/i },
  { rule: 'forbidden-env', re: /(?:^|\/)\.env(?:\.(?!example$)[^/]+)?$/i },
  { rule: 'forbidden-scratch-log', re: /(?:^|\/)scratch-[^/]+\.log$/i },
  { rule: 'forbidden-private-doc', re: /^(?:MISTAKES\.md|docs\/analysis\/|docs\/plans\/|docs\/goals\/|reqts\/mockups\/)/ },
]

const PERSONAL_EMAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com', 'icloud.com', 'me.com', 'mac.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'live.com'])

const MSG_PATTERNS: Array<{ rule: string; re: RegExp }> = [
  { rule: 'github-token', re: /\b(?:gh[pos]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/ },
  { rule: 'anthropic-key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { rule: 'openrouter-key', re: /\bsk-or-[A-Za-z0-9_-]{20,}/ },
  { rule: 'aws-key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { rule: 'slack-token', re: /\bxox[bp]-[A-Za-z0-9-]{10,}/ },
  { rule: 'private-key', re: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/ },
  { rule: 'tailnet-host', re: /\.ts\.net\b/i },
  { rule: 'tailnet-ip', re: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/ },
  { rule: 'user-path', re: /\/Users\/(?!demo\/|owner\/|user\/|alice\/|bob\/|example\/)[A-Za-z0-9._-]+\// },
]

export function checkForbiddenPath(filePath: string): string | null {
  for (const { rule, re } of FORBIDDEN_PATHS) {
    if (re.test(filePath)) return rule
  }
  return null
}

export function checkEmail(email: string, denylist: readonly string[], allowPersonal = false): string | null {
  const lower = email.trim().toLowerCase()
  if (lower === '') return 'empty-email'
  if (emailHitsDenylist(lower, denylist)) return 'denylist-email'
  if (!allowPersonal) {
    const at = lower.lastIndexOf('@')
    const domain = at === -1 ? '' : lower.slice(at + 1)
    if (PERSONAL_EMAIL_DOMAINS.has(domain)) return `personal-email (${domain}; set git config user.email to your GitHub noreply address)`
  }
  return null
}

export function checkCommitMessage(message: string, denylist: readonly string[]): string[] {
  const hits: string[] = []
  for (const { rule, re } of MSG_PATTERNS) {
    if (re.test(message)) hits.push(rule)
  }
  const lower = message.toLowerCase()
  for (const term of denylist) {
    if (term !== '' && lower.includes(term.toLowerCase())) {
      hits.push('denylist')
      break
    }
  }
  return hits
}

function defaultDenylistPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = env.DOCKETSHIP_LEAK_DENYLIST
  if (explicit !== undefined && explicit !== '') return existsSync(explicit) ? explicit : undefined
  const homePath = join(env.HOME ?? homedir(), '.config', 'docketship', 'leak-denylist.txt')
  return existsSync(homePath) ? homePath : undefined
}

function loadDenylistTerms(path: string | undefined): string[] {
  if (path === undefined || !existsSync(path)) return []
  return parseDenylist(readFileSync(path, 'utf8')).map((entry) => entry.needle)
}

function git(args: string[], cwd: string): { status: number; stdout: Buffer; stderr: string } {
  const res = spawnSync('git', args, { cwd, maxBuffer: 64 * 1024 * 1024 })
  return { status: res.status ?? 1, stdout: res.stdout ?? Buffer.alloc(0), stderr: (res.stderr ?? Buffer.alloc(0)).toString('utf8') }
}

function copyAllowFiles(repoRoot: string, stageDir: string): void {
  for (const rel of ['.leak-allow', 'tests/.leak-allow']) {
    const src = join(repoRoot, rel)
    if (!existsSync(src)) continue
    const dst = join(stageDir, rel)
    mkdirSync(dirname(dst), { recursive: true })
    writeFileSync(dst, readFileSync(src))
  }
}

function runLeakScan(targetDir: string, denylistPath: string | undefined): { ok: boolean; output: string } {
  const script = join(dirname(fileURLToPath(import.meta.url)), 'leak-scan.ts')
  const args = ['--experimental-strip-types', '--no-warnings', script, targetDir]
  if (denylistPath !== undefined) args.push('--denylist', denylistPath)
  const res = spawnSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
  const output = `${res.stdout ?? ''}${res.stderr ?? ''}`.trim()
  return { ok: res.status === 0, output }
}

function checkStaged(repoRoot: string, denylistPath: string | undefined, allowPersonal: boolean): number {
  const denylist = loadDenylistTerms(denylistPath)
  const problems: string[] = []

  const ident = git(['var', 'GIT_AUTHOR_IDENT'], repoRoot)
  const emailMatch = /<([^>]+)>/.exec(ident.stdout.toString('utf8'))
  const email = emailMatch?.[1] ?? git(['config', 'user.email'], repoRoot).stdout.toString('utf8').trim()
  const emailIssue = checkEmail(email, denylist, allowPersonal)
  if (emailIssue !== null) problems.push(`author email blocked: ${emailIssue}`)

  const staged = git(['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'], repoRoot)
  if (staged.status !== 0) {
    console.error(`git-leak-guard: git diff --cached failed: ${staged.stderr}`)
    return 2
  }
  const files = staged.stdout.toString('utf8').split('\0').filter(Boolean)
  for (const file of files) {
    const rule = checkForbiddenPath(file)
    if (rule !== null) problems.push(`${file}: ${rule}`)
  }

  if (files.length > 0) {
    const tempDir = mkdtempSync(join(tmpdir(), 'git-leak-guard-'))
    try {
      copyAllowFiles(repoRoot, tempDir)
      for (const file of files) {
        const blob = git(['show', `:${file}`], repoRoot)
        if (blob.status !== 0) continue
        const dst = join(tempDir, file)
        mkdirSync(dirname(dst), { recursive: true })
        writeFileSync(dst, blob.stdout)
      }
      const scan = runLeakScan(tempDir, denylistPath)
      if (!scan.ok) {
        for (const line of scan.output.split('\n')) {
          if (line !== '' && !/^\d+ findings$/.test(line)) problems.push(line)
        }
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  }

  if (problems.length > 0) {
    console.error('git-leak-guard (--staged) blocked this commit:')
    for (const p of problems) console.error(`  ${p}`)
    return 1
  }
  return 0
}

/** The new path and blob id of each entry in `git diff-tree -r -z` raw output (`:<modes> <old> <new> <status>\0<path>\0`, two paths for a rename or copy). */
function parseRawDiff(raw: string): { file: string; blob: string }[] {
  const tokens = raw.split('\0')
  const out: { file: string; blob: string }[] = []
  for (let i = 0; i < tokens.length; i += 1) {
    const meta = tokens[i] ?? ''
    if (!meta.startsWith(':')) continue
    const fields = meta.split(' ')
    const twoPaths = /^[RC]/.test(fields[4] ?? '')
    const file = tokens[i + (twoPaths ? 2 : 1)] ?? ''
    i += twoPaths ? 2 : 1
    if (file !== '') out.push({ file, blob: fields[3] ?? '' })
  }
  return out
}

function checkPush(repoRoot: string, range: string, denylistPath: string | undefined, allowPersonal: boolean): number {
  const denylist = loadDenylistTerms(denylistPath)
  const problems: string[] = []

  const revs = git(['rev-list', range], repoRoot)
  if (revs.status !== 0) {
    console.error(`git-leak-guard: git rev-list ${range} failed: ${revs.stderr}`)
    return 2
  }
  const commits = revs.stdout.toString('utf8').split('\n').filter(Boolean)
  if (commits.length === 0) return 0

  // The newest commit of the range, so a range that does not end at HEAD is read from its own tree.
  const tip = commits[0] ?? 'HEAD'
  const changedFiles = new Set<string>()
  /** Each file version a commit of the range wrote, by blob id, so a version a later commit deleted or rewrote is still scanned. */
  const versions: { sha: string; file: string; blob: string }[] = []
  for (const sha of commits) {
    const meta = git(['show', '-s', '--format=%ae%n%ce%n%B', sha], repoRoot).stdout.toString('utf8')
    const [authorEmail = '', committerEmail = '', ...msgLines] = meta.split('\n')
    const aErr = checkEmail(authorEmail, denylist, allowPersonal)
    if (aErr !== null) problems.push(`${sha.slice(0, 9)} author: ${aErr}`)
    const cErr = checkEmail(committerEmail, denylist, allowPersonal)
    if (cErr !== null) problems.push(`${sha.slice(0, 9)} committer: ${cErr}`)
    for (const hit of checkCommitMessage(msgLines.join('\n'), denylist)) {
      problems.push(`${sha.slice(0, 9)} commit message: ${hit}`)
    }
    const raw = git(['diff-tree', '--no-commit-id', '-r', '--diff-filter=ACMR', sha, '-z'], repoRoot)
    for (const { file, blob } of parseRawDiff(raw.stdout.toString('utf8'))) {
      changedFiles.add(file)
      versions.push({ sha, file, blob })
      const rule = checkForbiddenPath(file)
      if (rule !== null) problems.push(`${sha.slice(0, 9)} ${file}: ${rule}`)
    }
  }

  // A secret added in one commit and deleted or rewritten in a later commit of the same push still reaches the remote in the earlier commit.
  // Each such version is scanned from its own commit; a version the tip still holds is scanned once, below.
  const tipBlobs = new Map<string, string>()
  for (const entry of git(['ls-tree', '-r', '-z', tip], repoRoot).stdout.toString('utf8').split('\0').filter(Boolean)) {
    const [meta = '', path = ''] = entry.split('\t')
    tipBlobs.set(path, meta.split(' ')[2] ?? '')
  }
  const scanned = new Set<string>()
  for (const sha of commits) {
    const stale = versions.filter((v) => v.sha === sha && tipBlobs.get(v.file) !== v.blob && !scanned.has(`${v.file}\0${v.blob}`))
    if (stale.length === 0) continue
    const tempDir = mkdtempSync(join(tmpdir(), 'git-leak-guard-push-'))
    try {
      copyAllowFiles(repoRoot, tempDir)
      for (const v of stale) {
        scanned.add(`${v.file}\0${v.blob}`)
        const blob = git(['cat-file', 'blob', v.blob], repoRoot)
        if (blob.status !== 0) continue
        const dst = join(tempDir, v.file)
        mkdirSync(dirname(dst), { recursive: true })
        writeFileSync(dst, blob.stdout)
      }
      const scan = runLeakScan(tempDir, denylistPath)
      if (!scan.ok) {
        for (const line of scan.output.split('\n')) {
          if (line !== '' && !/^\d+ findings$/.test(line)) problems.push(`${sha.slice(0, 9)} (a later commit in this push changed or deleted the file): ${line}`)
        }
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  }

  if (changedFiles.size > 0) {
    const tempDir = mkdtempSync(join(tmpdir(), 'git-leak-guard-push-'))
    try {
      copyAllowFiles(repoRoot, tempDir)
      for (const file of changedFiles) {
        const blob = git(['show', `${tip}:${file}`], repoRoot)
        if (blob.status !== 0) continue
        const dst = join(tempDir, file)
        mkdirSync(dirname(dst), { recursive: true })
        writeFileSync(dst, blob.stdout)
      }
      const scan = runLeakScan(tempDir, denylistPath)
      if (!scan.ok) {
        for (const line of scan.output.split('\n')) {
          if (line !== '' && !/^\d+ findings$/.test(line)) problems.push(line)
        }
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  }

  if (problems.length > 0) {
    console.error('git-leak-guard (--push) blocked this push:')
    for (const p of problems) console.error(`  ${p}`)
    return 1
  }
  return 0
}

function main(argv: string[]): number {
  const mode = argv[0]
  const repoRoot = resolve('.')
  const denylistPath = defaultDenylistPath()
  const allowPersonal = process.env.DOCKETSHIP_ALLOW_PERSONAL_EMAIL === '1'
  if (mode === '--staged') return checkStaged(repoRoot, denylistPath, allowPersonal)
  if (mode === '--push' && argv[1] !== undefined) return checkPush(repoRoot, argv[1], denylistPath, allowPersonal)
  console.error('usage: git-leak-guard.ts --staged | --push <rev-range>')
  return 2
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)))
}
