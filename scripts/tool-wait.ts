/**
 * tool-wait: measures where coding agents wait, from Claude Code transcripts.
 *
 * A transcript line of type `assistant` carries each `tool_use` block and the
 * time it was written. A later line of type `user` carries the matching
 * `tool_result`. The wait of one call is the second timestamp minus the first,
 * so it includes PreToolUse hooks, a permission prompt, and the tool itself.
 *
 * The script also splits each session's wall clock by the line that ends each
 * gap: an assistant line ends model time, a tool result ends tool time, a
 * task notification ends a background wait, any other user line ends idle
 * time.
 *
 * Usage:
 *   node scripts/tool-wait.ts [--root <dir>]... [--out <file.json>]
 *     [--slow <file.ndjson>] [--slow-ms 30000] [--since YYYY-MM-DD]
 *     [--group <name>=<substring of the project folder name>]...
 *
 * Output holds tool names, normalized command heads and durations. The slow
 * call file holds the first 120 characters of a command with long opaque
 * strings masked. Neither file holds tool results.
 */
import { createReadStream, createWriteStream, readdirSync, statSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

interface Stat {
  n: number
  sum: number
  max: number
  err: number
  timeout: number
  /** Calls that ended at the default 2-minute Bash limit. */
  hit2m: number
  /** Calls that ended at the 10-minute Bash limit. */
  hit10m: number
  hist: number[]
}

interface Pending {
  ts: number
  tool: string
  key: string
  family: string
  head: string
  cheap: boolean
  background: boolean
}

const HUMAN_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode'])
const DELEGATE_TOOLS = new Set(['Agent', 'Task', 'Workflow'])
const TWO_WORD = new Set([
  'git',
  'gh',
  'pnpm',
  'npm',
  'npx',
  'docker',
  'cargo',
  'uv',
  'make',
  'docketship',
  'aws',
  'turbo',
  'orb',
  'tailscale',
  'pulumi',
  'chezmoi',
  'brew',
])
const THREE_WORD = new Set([
  'pnpm exec',
  'pnpm run',
  'pnpm dlx',
  'uv run',
  'docker compose',
  'gh pr',
  'gh run',
  'gh issue',
  'gh repo',
  'gh workflow',
  'git worktree',
  'git stash',
  'npx vitest',
  'npx playwright',
])
const FLAG_WITH_VALUE = new Set(['-C', '--filter', '-F', '--dir', '-w', '--prefix', '-R', '--repo'])

/** Ordered: the first matching family owns the call. Heaviest first. */
const FAMILIES: [string, RegExp][] = [
  ['ci-watch', /\b(checks --watch|run watch|pr checks)\b/],
  ['sleep', /(^|[\s;&|(])sleep\s+\d/],
  ['test.sh', /\btest\.sh\b/],
  ['vitest', /\b(vitest|pnpm (run )?test|pnpm check|npm test|test:(full|unit|affected|contract))\b/],
  ['pytest', /\bpytest\b/],
  ['playwright', /\bplaywright\b/],
  ['build', /\b(pnpm (run )?build|tsup|vite build|turbo|docker build|astro build|next build)\b/],
  ['install', /\b(pnpm (i|install|add)|npm (i|install|ci)|uv sync|pip install|brew install)\b/],
  ['typecheck', /\b(tsc|typecheck|mypy|pyright)\b/],
  ['lint', /\b(lint|knip|eslint|ruff|biome|prettier)\b/],
  ['done-check', /\bdone-check\b/],
  ['git-push', /\bgit\b.*\bpush\b/],
  ['git-net', /\bgit\b.*\b(fetch|pull|clone)\b/],
  ['docker', /\b(docker|orb)\b/],
  ['ssh', /\b(ssh|scp|rsync)\b/],
  ['cloud', /\b(aws|pulumi|wrangler|vercel)\b/],
  ['curl', /\bcurl\b/],
  ['gh', /(^|[\s;&|(/])gh\s/],
  ['git', /\bgit\b/],
  ['search', /\b(rg|grep|find|fd|graphify)\b/],
]

/** A foreground tool call cannot run past the 10-minute limit; a longer wait is a permission prompt or a sleeping machine. */
const BLOCKED_MS = 630_000
/** A model gap longer than this is a rate limit, a retry or a sleeping machine. */
const STALL_MS = 600_000
const LOOP = /^(for|until|while)\b[\s\S]*?\bdo\s+/

const CHEAP = /^(git (status|log|diff|branch|rev-parse|show)|ls|cat|echo|pwd|head|tail|wc|sed|date|which)\b/

const newStat = (): Stat => ({ n: 0, sum: 0, max: 0, err: 0, timeout: 0, hit2m: 0, hit10m: 0, hist: [] })

/** Log buckets, four per octave, so a quantile is within ~19%. */
const bucketOf = (ms: number): number => (ms < 1 ? 0 : Math.floor(Math.log2(ms) * 4) + 1)
const bucketMs = (b: number): number => (b === 0 ? 0 : Math.round(2 ** (b / 4)))

function add(map: Map<string, Stat>, key: string, ms: number, err: boolean, timeout: boolean): void {
  let s = map.get(key)
  if (!s) map.set(key, (s = newStat()))
  s.n += 1
  s.sum += ms
  if (ms > s.max) s.max = ms
  if (err) s.err += 1
  if (timeout) s.timeout += 1
  if (ms >= 119_500 && ms <= 125_000) s.hit2m += 1
  if (ms >= 598_000 && ms <= BLOCKED_MS) s.hit10m += 1
  const b = bucketOf(ms)
  s.hist[b] = (s.hist[b] ?? 0) + 1
}

function quantile(s: Stat, q: number): number {
  const target = s.n * q
  let seen = 0
  for (let b = 0; b < s.hist.length; b += 1) {
    seen += s.hist[b] ?? 0
    if (seen >= target) return Math.min(bucketMs(b), s.max)
  }
  return s.max
}

/** Strips `cd x &&`, env assignments and wrappers, then keeps the command head. */
export function commandKey(command: string): string {
  let c = command.trim()
  for (let i = 0; i < 6; i += 1) {
    const before = c
    c = c
      .replace(/^cd\s+("[^"]*"|'[^']*'|\S+)[ \t]*(&&|;|\n)\s*/, '')
      .replace(/^(export\s+)?[A-Za-z_][A-Za-z0-9_]*=\$\((?:[^()]|\([^()]*\))*\)\s*(;|&&)?\s*/, '')
      .replace(/^(export\s+)?[A-Za-z_][A-Za-z0-9_]*=("[^"]*"|'[^']*'|\S*)\s*(;|&&)?\s*/, '')
      .replace(/^set\s+-[a-z]+\s*(;|&&)\s*/, '')
      .replace(/^(rtk proxy|rtk|time|command|nice\s+-n\s+\d+|nice|sudo|timeout\s+\S+)\s+/, '')
    if (c === before) break
  }
  const loop = LOOP.exec(c)
  if (loop) return `${loop[1]}: ${commandKey(c.slice(loop[0].length))}`
  const raw = c.split(/[\s]+/).slice(0, 12)
  const words: string[] = []
  for (let i = 0; i < raw.length && words.length < 3; i += 1) {
    const w = raw[i] ?? ''
    if (/^[;&|<>()]/.test(w)) break
    if (words.length > 0 && w.startsWith('-')) {
      if (FLAG_WITH_VALUE.has(w)) i += 1
      continue
    }
    const base = w.includes('/') ? w.slice(w.lastIndexOf('/') + 1) : w
    words.push(base.replace(/["'`]/g, '').slice(0, 30))
  }
  const one = words[0] ?? ''
  const two = words.slice(0, 2).join(' ')
  if (THREE_WORD.has(two)) return words.join(' ')
  if (TWO_WORD.has(one) || one.endsWith('.sh') || one.endsWith('.ts')) return two
  return one
}

export function familyOf(command: string): string {
  for (const [name, re] of FAMILIES) if (re.test(command)) return name
  return 'other'
}

/** The first `--group name=substring` whose substring the project folder name contains, else `other`. */
export function groupOf(slug: string, groups: [string, string][]): string {
  const s = slug.toLowerCase()
  for (const [name, part] of groups) if (s.includes(part)) return name
  return 'other'
}

const mask = (s: string): string =>
  s
    .replace(/[A-Za-z0-9_\-+=]{24,}/g, '***')
    .replace(/\s+/g, ' ')
    .slice(0, 120)

function hash(id: string): number {
  let a = 0x811c9dc5
  let b = 0x1b873593
  for (let i = 0; i < id.length; i += 1) {
    const c = id.charCodeAt(i)
    a = Math.imul(a ^ c, 0x01000193)
    b = Math.imul(b ^ c, 0x85ebca6b) + a
  }
  return (a >>> 0) * 0x200000 + ((b >>> 0) & 0x1fffff)
}

function* walk(dir: string): Generator<string> {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) {
    const p = join(dir, name)
    if (name.endsWith('.jsonl')) yield p
    else if (!name.includes('.')) {
      try {
        if (statSync(p).isDirectory()) yield* walk(p)
      } catch {
        /* a file removed mid-walk */
      }
    }
  }
}

function resultText(block: Record<string, unknown>): string {
  const c = block['content']
  if (typeof c === 'string') return c.slice(0, 400)
  if (Array.isArray(c)) {
    const first = c[0] as Record<string, unknown> | undefined
    const t = first?.['text']
    if (typeof t === 'string') return t.slice(0, 400)
  }
  return ''
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const roots: string[] = []
  let out = 'tool-wait.json'
  let slowPath = 'tool-wait-slow.ndjson'
  let slowMs = 30_000
  let since = 0
  const groups: [string, string][] = []
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    const v = argv[i + 1] ?? ''
    if (a === '--root') roots.push(v)
    else if (a === '--out') out = v
    else if (a === '--slow') slowPath = v
    else if (a === '--slow-ms') slowMs = Number(v)
    else if (a === '--since') since = Date.parse(v)
    else if (a === '--group') groups.push([v.slice(0, v.indexOf('=')), v.slice(v.indexOf('=') + 1).toLowerCase()])
    else continue
    i += 1
  }
  if (roots.length === 0) roots.push(join(homedir(), '.claude', 'projects'))

  const seenCalls = new Set<number>()
  const seenLines = new Set<number>()
  const byTool = new Map<string, Stat>()
  const byFamily = new Map<string, Stat>()
  const byKey = new Map<string, Stat>()
  const byMonth = new Map<string, Stat>()
  const partition = new Map<string, number>()
  /** 5-minute bucket -> sessions with a tool result in it. */
  const active = new Map<number, Set<number>>()
  const samples: number[] = []
  const families: string[] = []
  const familyIndex = (f: string): number => {
    const i = families.indexOf(f)
    return i >= 0 ? i : families.push(f) - 1
  }
  const byHook = new Map<string, Stat>()
  const slow = createWriteStream(slowPath)
  let files = 0
  let bytes = 0
  let calls = 0
  let orphans = 0
  let first = Infinity
  let last = 0

  for (const root of roots) {
    for (const top of readdirSync(root)) {
      const group = groupOf(top, groups)
      for (const file of walk(join(root, top))) {
        const st = statSync(file)
        if (since && st.mtimeMs < since) continue
        files += 1
        bytes += st.size
        const sub = file.includes('/subagents/') ? 'sub' : 'main'
        const fileId = hash(file)
        const pending = new Map<string, Pending>()
        let prev = 0
        const rl = createInterface({ input: createReadStream(file), crlfDelay: Infinity })
        for await (const line of rl) {
          if (line.includes('"hook_success"') && line.length < 20_000) {
            try {
              const a = (JSON.parse(line) as Record<string, Record<string, unknown>>)['attachment']
              if (a?.['type'] === 'hook_success' && typeof a['durationMs'] === 'number') {
                const name = String(a['hookName'])
                  .replace(/:mcp__.*/, ':mcp')
                  .replace(/:(?!Bash|Read|startup|compact|mcp).*/, ':other')
                add(byHook, `${name}\t${mask(String(a['command'] ?? '')).slice(0, 60)}`, a['durationMs'], false, false)
              }
            } catch {
              /* not a hook line */
            }
            continue
          }
          const isAssistant = line.includes('"type":"assistant"')
          if (!isAssistant && !line.includes('"type":"user"')) continue
          let o: Record<string, unknown>
          try {
            o = JSON.parse(line) as Record<string, unknown>
          } catch {
            continue
          }
          const type = o['type']
          if (type !== 'assistant' && type !== 'user') continue
          const ts = Date.parse(String(o['timestamp'] ?? ''))
          if (!Number.isFinite(ts)) continue
          if (since && ts < since) continue
          const uuid = hash(String(o['uuid'] ?? '') + String(o['timestamp']))
          if (seenLines.has(uuid)) {
            prev = 0
            continue
          }
          seenLines.add(uuid)
          if (ts < first) first = ts
          if (ts > last) last = ts
          const message = o['message'] as Record<string, unknown> | undefined
          const content = message?.['content']
          const blocks = Array.isArray(content) ? (content as Record<string, unknown>[]) : []
          const gap = prev ? Math.max(0, ts - prev) : 0
          prev = ts
          let kind = type === 'assistant' ? (gap > STALL_MS ? 'model-stall' : 'model') : 'idle'

          if (type === 'assistant') {
            for (const b of blocks) {
              if (b['type'] !== 'tool_use') continue
              const id = String(b['id'])
              const tool = String(b['name'])
              const input = (b['input'] ?? {}) as Record<string, unknown>
              const command = tool === 'Bash' && typeof input['command'] === 'string' ? input['command'] : ''
              const key = command ? commandKey(command) : ''
              pending.set(id, {
                ts,
                tool,
                key,
                family: command ? familyOf(command) : '',
                head: command ? mask(command) : '',
                cheap: CHEAP.test(key) && !/&&|;|\|/.test(command),
                background: input['run_in_background'] === true,
              })
            }
          } else {
            if (typeof content === 'string' && content.includes('<task-notification')) kind = 'background-wait'
            for (const b of blocks) {
              if (b['type'] === 'text' && String(b['text'] ?? '').includes('<task-notification')) kind = 'background-wait'
              if (b['type'] !== 'tool_result') continue
              const id = String(b['tool_use_id'])
              const p = pending.get(id)
              if (!p) {
                orphans += 1
                continue
              }
              pending.delete(id)
              const h = hash(id)
              if (seenCalls.has(h)) continue
              seenCalls.add(h)
              const ms = ts - p.ts
              if (ms < 0) continue
              calls += 1
              const err = b['is_error'] === true
              const text = err || ms > 20_000 ? resultText(b) : ''
              const timeout = /timed out|timeout of \d+ms|SIGKILL|Killed: 9|heap out of memory|ENOMEM/i.test(text)
              kind = HUMAN_TOOLS.has(p.tool) ? 'human-answer' : DELEGATE_TOOLS.has(p.tool) ? 'delegation' : ms > BLOCKED_MS ? 'blocked' : 'tool'
              const toolName = p.tool.startsWith('mcp__') ? p.tool.split('__').slice(0, 2).join('__') + '__*' : p.tool
              if (kind === 'blocked') {
                add(byTool, `all\tblocked: ${toolName}`, ms, err, timeout)
                slow.write(
                  `${JSON.stringify({ t: new Date(p.ts).toISOString(), group, sub, tool: toolName, family: 'blocked', key: p.key, ms, head: p.head, session: fileId })}\n`,
                )
                continue
              }
              add(byTool, `${group}\t${toolName}`, ms, err, timeout)
              add(byTool, `all\t${toolName}`, ms, err, timeout)
              if (p.tool === 'Bash' && !p.background) {
                add(byFamily, `${group}\t${p.family}`, ms, err, timeout)
                add(byFamily, `all\t${p.family}`, ms, err, timeout)
                add(byKey, `${group}\t${p.key}`, ms, err, timeout)
                add(byMonth, `${new Date(ts).toISOString().slice(0, 7)}\t${p.family}`, ms, err, timeout)
                const bucket = Math.floor(p.ts / 300_000)
                samples.push(bucket, ms, familyIndex(p.cheap ? 'cheap' : p.family))
                if (p.cheap) add(byMonth, `${new Date(ts).toISOString().slice(0, 7)}\tcheap`, ms, err, timeout)
                let set = active.get(bucket)
                if (!set) active.set(bucket, (set = new Set()))
                set.add(fileId)
              }
              if (ms >= slowMs || timeout) {
                slow.write(
                  `${JSON.stringify({ t: new Date(p.ts).toISOString(), group, sub, tool: toolName, family: p.family, key: p.key, ms, err, timeout, bg: p.background, head: p.head, session: fileId })}\n`,
                )
              }
            }
          }
          if (gap) {
            const k = `${group}\t${sub}\t${kind}`
            partition.set(k, (partition.get(k) ?? 0) + gap)
          }
        }
      }
    }
  }
  await new Promise((resolve) => slow.end(resolve))

  /** Bash calls by family, bucketed by how many sessions ran Bash in the same 5 minutes. `cheap` is a single read-only command. */
  const byLoad = new Map<string, Stat>()
  for (let i = 0; i < samples.length; i += 3) {
    const n = active.get(samples[i] ?? 0)?.size ?? 1
    const band = n <= 1 ? '01' : n <= 3 ? '02-03' : n <= 6 ? '04-06' : n <= 10 ? '07-10' : n <= 15 ? '11-15' : '16+'
    add(byLoad, `${families[samples[i + 2] ?? 0]}\t${band}`, samples[i + 1] ?? 0, false, false)
  }

  const rows = (map: Map<string, Stat>, limit: number) =>
    [...map.entries()]
      .sort((a, b) => b[1].sum - a[1].sum)
      .slice(0, limit)
      .map(([key, s]) => ({
        key,
        n: s.n,
        totalMin: Math.round(s.sum / 6000) / 10,
        p50: quantile(s, 0.5),
        p90: quantile(s, 0.9),
        p99: quantile(s, 0.99),
        max: s.max,
        err: s.err,
        timeout: s.timeout,
        hit2m: s.hit2m,
        hit10m: s.hit10m,
      }))

  const report = {
    machine: hostname().split('.')[0],
    roots: roots.length,
    files,
    gigabytes: Math.round(bytes / 1e8) / 10,
    calls,
    orphans,
    first: new Date(first).toISOString(),
    last: new Date(last).toISOString(),
    partitionHours: Object.fromEntries([...partition.entries()].sort().map(([k, v]) => [k, Math.round(v / 360_000) / 10])),
    byTool: rows(byTool, 80),
    byFamily: rows(byFamily, 120),
    byKey: rows(byKey, 250),
    byMonth: rows(byMonth, 400).sort((a, b) => a.key.localeCompare(b.key)),
    byConcurrency: rows(byLoad, 200).sort((a, b) => a.key.localeCompare(b.key)),
    byHook: rows(byHook, 60),
  }
  createWriteStream(out).end(`${JSON.stringify(report, null, 1)}\n`)
  process.stdout.write(`${report.machine}: ${files} files, ${report.gigabytes} GB, ${calls} calls -> ${out}\n`)
}

if (process.argv[1]?.endsWith('tool-wait.ts')) void main()
