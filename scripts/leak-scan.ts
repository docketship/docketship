#!/usr/bin/env node
/**
 * scripts/leak-scan.ts
 *
 * #3288: `node scripts/leak-scan.ts <dir> [--denylist <file>]` reads every text file under <dir> and prints one line per file that
 * names a private host, person, repo, path or credential: `path:line rule-id`, then `N findings`. Exit 1 when N > 0, exit 2 on a usage
 * or read error. Three rule sets:
 *   - the denylist file (one literal string per line, `#` comments, case-insensitive): a hit prints `denylist`, never the string or its line in the file,
 *     so the findings do not depend on the order of the terms (#3544);
 *   - secret shapes (Sentry DSN, GitHub, Anthropic and OpenRouter tokens, AWS keys, Slack tokens, private keys, redis credentials),
 *     joined by the findings of `gitleaks` when it is on PATH (printed as `gitleaks:<RuleID>`);
 *   - generic shapes (`*.ts.net`, tailnet and RFC1918 addresses, `/Users/<name>/` paths, email addresses outside example.com).
 * `<dir>/.leak-allow` lists accepted matches as `path rule-id reason` (`#` comments); an entry removes every finding of that rule in
 * that file. A `.leak-allow` in a subdirectory (`tests/.leak-allow`, #3310) lists paths relative to its own directory; no
 * `.leak-allow` file is scanned. `#1234` and `repo#1234` references print as an `info` count, since the private tracker's issue numbers are not findings.
 * The scan skips `.git`, `node_modules`, `.worktrees` and files holding a NUL byte. Node strips the types itself, so this file sticks
 * to erasable TS syntax; it imports node: builtins and `src/core/leak-denylist.ts`, which does the same.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseDenylist } from '../src/core/leak-denylist.ts'

export interface Finding {
  path: string
  line: number
  rule: string
}

interface Rule {
  id: string
  re: RegExp
}

const SKIP_DIRS = new Set(['.git', 'node_modules', '.worktrees'])
const ALLOW_FILE = '.leak-allow'
const BINARY_SNIFF_BYTES = 8000
const OCTET = '(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)'

const SECRET_RULES: Rule[] = [
  { id: 'sentry-dsn', re: /https?:\/\/[0-9a-f]{32}(?::[0-9a-f]{32})?@[^/\s"']+\/\d+/i },
  { id: 'github-token', re: /\b(?:gh[pos]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/ },
  { id: 'anthropic-key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { id: 'openrouter-key', re: /\bsk-or-[A-Za-z0-9_-]{20,}/ },
  { id: 'aws-key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: 'slack-token', re: /\bxox[bp]-[A-Za-z0-9-]{10,}/ },
  { id: 'private-key', re: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/ },
  { id: 'redis-credentials', re: /\brediss?:\/\/[^\s:@/]*:[^\s@/]+@/ },
]

const GENERIC_RULES: Rule[] = [
  { id: 'tailnet-host', re: /\.ts\.net\b/i },
  { id: 'tailnet-ip', re: new RegExp(`(?<![\\d.])100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.${OCTET}\\.${OCTET}(?![\\d]|\\.\\d)`) },
  { id: 'private-ip', re: new RegExp(`(?<![\\d.])(?:10\\.${OCTET}|172\\.(?:1[6-9]|2\\d|3[01])|192\\.168)\\.${OCTET}\\.${OCTET}(?![\\d]|\\.\\d)`) },
  { id: 'user-path', re: /\/Users\/[A-Za-z0-9._-]+\// },
]

const EMAIL_RE = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g
const ALLOWED_EMAIL_DOMAINS = new Set(['example.com', 'example.org', 'users.noreply.github.com'])
/** `#1234`, `#9` and `docketship#1234`; not `&#39;` or a hex colour (six digits). */
const ISSUE_REF_RE = /(?:[A-Za-z0-9_.-]+\/)?[A-Za-z][A-Za-z0-9_.-]*#\d{1,5}\b|(?<![\w&#])#\d{1,5}\b/g

/** True when the address sits in `https://key@host` or `user:pass@host`, which a secret rule already covers. */
function isUserinfo(line: string, start: number): boolean {
  const before = line.slice(0, start)
  return before.endsWith('/') || (before.endsWith(':') && !before.endsWith('mailto:'))
}

function emailMatches(line: string): boolean {
  for (const m of line.matchAll(EMAIL_RE)) {
    if (ALLOWED_EMAIL_DOMAINS.has(m[1]!.toLowerCase()) || isUserinfo(line, m.index)) continue
    return true
  }
  return false
}

/** The accepted `path\0rule-id` pairs. Throws on an entry that lacks a path, a rule id or a reason. */
export function parseAllow(text: string): Set<string> {
  const keys = new Set<string>()
  text.split('\n').forEach((raw, i) => {
    const entry = raw.trim()
    if (entry === '' || entry.startsWith('#')) return
    const m = /^(\S+)\s+(\S+)\s+(\S.*)$/.exec(entry)
    if (!m) throw new Error(`${ALLOW_FILE}:${i + 1}: expected "path rule-id reason"`)
    keys.add(`${m[1]}\0${m[2]}`)
  })
  return keys
}

function* walk(root: string, dir = root): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) yield* walk(root, full)
    } else if (entry.isFile() && entry.name !== ALLOW_FILE) {
      yield full
    }
  }
}

export interface ScanResult {
  findings: Finding[]
  issueRefs: number
}

export function scanTree(root: string, denylist: Array<{ line: number; needle: string }>): ScanResult {
  const findings: Finding[] = []
  let issueRefs = 0
  const rules = [...SECRET_RULES, ...GENERIC_RULES]
  for (const file of walk(root)) {
    const buf = readFileSync(file)
    if (buf.subarray(0, BINARY_SNIFF_BYTES).includes(0)) continue
    const path = relative(root, file).split(sep).join('/')
    buf.toString('utf8').split('\n').forEach((line, i) => {
      const lower = line.toLowerCase()
      const hit = (rule: string) => findings.push({ path, line: i + 1, rule })
      if (denylist.some((d) => lower.includes(d.needle))) hit('denylist')
      for (const r of rules) if (r.re.test(line)) hit(r.id)
      if (emailMatches(line)) hit('email')
      issueRefs += [...line.matchAll(ISSUE_REF_RE)].length
    })
  }
  return { findings, issueRefs }
}

/** The findings of `gitleaks dir` as `gitleaks:<RuleID>`, or none when gitleaks is not on PATH. Throws when it runs and fails. */
export function gitleaksFindings(root: string): Finding[] {
  const work = mkdtempSync(join(tmpdir(), 'leak-scan-'))
  try {
    const reportPath = join(work, 'report.json')
    const run = spawnSync('gitleaks', ['dir', root, '--no-banner', '--redact', '--exit-code', '0', '--report-format', 'json', '--report-path', reportPath], { encoding: 'utf8' })
    if ((run.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return []
    if (run.error || run.status !== 0) throw new Error(`gitleaks failed: ${run.error?.message ?? run.stderr.trim().split('\n').at(-1)}`)
    const report = JSON.parse(readFileSync(reportPath, 'utf8') || '[]') as Array<{ RuleID: string; File: string; StartLine: number }>
    return report
      .map((f) => ({ path: relative(root, resolve(f.File)).split(sep).join('/'), line: f.StartLine, rule: `gitleaks:${f.RuleID}` }))
      .filter((f) => !f.path.startsWith('..') && !f.path.split('/').some((seg) => SKIP_DIRS.has(seg)) && f.path.split('/').at(-1) !== ALLOW_FILE)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

export function formatReport(findings: Finding[], issueRefs: number, allowed: number): string[] {
  const sorted = [...findings].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line || (a.rule < b.rule ? -1 : 1)))
  const lines = sorted.map((f) => `${f.path}:${f.line} ${f.rule}`)
  if (issueRefs > 0) lines.push(`info issue-references ${issueRefs}`)
  if (allowed > 0) lines.push(`info allowed ${allowed}`)
  const counts = new Map<string, number>()
  for (const f of sorted) counts.set(f.rule, (counts.get(f.rule) ?? 0) + 1)
  for (const [rule, n] of [...counts].sort(([a], [b]) => (a < b ? -1 : 1))) lines.push(`count ${rule} ${n}`)
  lines.push(`${findings.length} findings`)
  return lines
}

function main(argv: string[]): number {
  const flagAt = argv.indexOf('--denylist')
  const denylistPath = flagAt === -1 ? undefined : argv[flagAt + 1]
  const dirs = argv.filter((a, i) => !a.startsWith('--') && (flagAt === -1 || i !== flagAt + 1))
  if (dirs.length !== 1 || (flagAt !== -1 && denylistPath === undefined)) {
    console.error('usage: leak-scan.ts <dir> [--denylist <file>]')
    return 2
  }
  const root = resolve(dirs[0]!)
  try {
    if (!statSync(root).isDirectory()) throw new Error('not a directory')
  } catch {
    console.error(`leak-scan: cannot read directory ${dirs[0]}`)
    return 2
  }
  try {
    let denylist: Array<{ line: number; needle: string }> = []
    if (denylistPath !== undefined) {
      try {
        denylist = parseDenylist(readFileSync(denylistPath, 'utf8'))
      } catch {
        throw new Error(`cannot read denylist file ${denylistPath}`)
      }
    }
    const allowCache = new Map<string, Set<string>>()
    // Reads each allow file once. The root's loads before the scan, so a malformed entry fails the run even with no finding.
    const allowIn = (dir: string): Set<string> => {
      let allow = allowCache.get(dir)
      if (allow === undefined) {
        try {
          allow = parseAllow(readFileSync(join(root, dir, ALLOW_FILE), 'utf8'))
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
          allow = new Set()
        }
        allowCache.set(dir, allow)
      }
      return allow
    }
    allowIn('')
    /** True when the `.leak-allow` in the root or in a directory above the file lists the finding, with the path relative to that directory. */
    const allowed = (f: Finding): boolean => {
      const segments = f.path.split('/')
      for (let i = 0; i < segments.length; i += 1) if (allowIn(segments.slice(0, i).join('/')).has(`${segments.slice(i).join('/')}\0${f.rule}`)) return true
      return false
    }
    const scan = scanTree(root, denylist)
    const all = [...scan.findings, ...gitleaksFindings(root)]
    const kept = all.filter((f) => !allowed(f))
    for (const line of formatReport(kept, scan.issueRefs, all.length - kept.length)) console.log(line)
    return kept.length > 0 ? 1 : 0
  } catch (err) {
    console.error(`leak-scan: ${(err as Error).message}`)
    return 2
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
