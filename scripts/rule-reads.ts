#!/usr/bin/env node
/**
 * docketship#4623: samples story-thread transcripts and prints, per file under `src/templates/rules/`, how many sampled threads hit the file's trigger and how many of those ran `docketship rule <file>` first.
 *   node --experimental-strip-types --no-warnings scripts/rule-reads.ts --since <ISO instant> [--last 20] [--root <dir>]...
 * Output: one `<file>: N of M` line per rules file on stdout (M = sampled threads that hit the trigger, N = those whose first `docketship rule <file>` came at or before their first triggering action). `sampled ...` goes to stderr.
 * A sampled thread is one of the `--last` newest transcripts whose first user message starts `Work story ` and whose first event is at or after `--since`.
 * Roots default to `CONDUCTOR_TRANSCRIPT_ROOTS` (colon-separated), else `~/.claude/projects` and each `~/.claude-swap-backup/sessions/*\/projects`. Each root holds `<project dir>/<session id>.jsonl`.
 * Triggers are the transcript signals in `TRIGGERS` below, one per rules file; reqts/rule-reads.md lists them and what each misses.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** One tool call or assistant message of a thread: `tool` is the tool name (`text` for a message), `command` the Bash command, `body` every input value and message text joined. */
interface Action { tool: string; command: string; body: string }

const RULES_DIR = new URL('../src/templates/rules/', import.meta.url)
const USAGE = 'usage: rule-reads.ts --since <ISO instant> [--last <n>] [--root <dir>]...\nSamples the newest story-thread transcripts since the instant and prints `<rules file>: N of M` for each file under src/templates/rules/.\n'

const bash = (re: RegExp) => (a: Action): boolean => a.tool === 'Bash' && re.test(a.command)
const tool = (re: RegExp) => (a: Action): boolean => re.test(a.tool)
const either = (...ps: Array<(a: Action) => boolean>) => (a: Action): boolean => ps.some((p) => p(a))
const PARKED = (a: Action): boolean => /needs-decision|## Parked|WAITING ON OWNER/.test(a.body)

/** The transcript signal that a thread reached the trigger named in `_work-rules.md` and `_contract.md`. A rules file with no entry here counts no thread. */
const TRIGGERS: Record<string, (a: Action) => boolean> = {
  'before-pr': bash(/\bgh pr create\b/),
  tests: bash(/\b(vitest|pnpm (run )?test\S*|docker run)\b/),
  'deleting-code': bash(/\bgit (rm|mv)\b/),
  'red-checks': bash(/\bgh pr checks\b|\bgh get \S+ checks\b/),
  'child-briefs': tool(/^(Agent|Task)$|delegate_task|create_threads|t3_thread_launch/),
  'follow-ups': either(bash(/\bstory file\b|\bgh issue create\b/), tool(/create_issue$/)),
  waiting: either(tool(/t3_background_wait|^Monitor$|schedule_task|ScheduleWakeup/), (a) => a.tool === 'text' && /^WAITING ON /m.test(a.body)),
  rebasing: bash(/\bgit (rebase|merge)\b|--force-with-lease/),
  'merge-policy': bash(/\bgh pr (merge|comment|review)\b|\bgh api\b.*\/(pulls|issues)\/\d+\/(comments|reviews)/),
  'done-when-drafting': either(bash(/\bgh api\b.*\/issues\/\d+\b.*(-X|--method) PATCH/), (a) => /## Done when/.test(a.body)),
  'owner-only': PARKED,
  'parking-brief': PARKED,
  decisions: either(PARKED, (a) => /## Guesses/.test(a.body), tool(/AskUserQuestion/)),
}

export function ruleNames(): string[] {
  return readdirSync(RULES_DIR).filter((f) => f.endsWith('.md')).map((f) => f.replace(/\.md$/, '')).sort()
}

/** The rule names a Bash command reads with `docketship rule` (`cli.js rule`): bare name, `rules/<name>` or `<name>.md`, flags before or after. */
export function rulesRead(command: string): string[] {
  const names: string[] = []
  for (const m of command.matchAll(/(?:cli\.js|docketship)\s+rule\s+([^;&|\n]*)/g)) {
    for (const token of (m[1] ?? '').split(/\s+/)) {
      if (token === '' || token.startsWith('--')) continue
      names.push(token.replace(/^rules\//, '').replace(/\.md$/, ''))
    }
  }
  return names
}

interface Transcript { start: string; actions: Action[] }

interface RawEvent { type?: string; timestamp?: string; message?: { content?: unknown } }

const texts = (content: unknown): string[] =>
  typeof content === 'string' ? [content] : Array.isArray(content) ? content.flatMap((c: { type?: string; text?: string }) => (c.type === 'text' && typeof c.text === 'string' ? [c.text] : [])) : []

/** `undefined` when the file is not a story thread (its first user message does not start `Work story `) or has no timestamp. */
export function parseTranscript(raw: string): Transcript | undefined {
  let start: string | undefined
  let story = false
  const actions: Action[] = []
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue
    let ev: RawEvent
    try {
      ev = JSON.parse(line) as RawEvent
    } catch {
      continue
    }
    if (ev.type === 'user' && start === undefined) {
      story = texts(ev.message?.content).some((t) => t.trimStart().startsWith('Work story '))
      start = ev.timestamp
      if (!story) return undefined
    }
    if (ev.type !== 'assistant' || !Array.isArray(ev.message?.content)) continue
    for (const c of ev.message.content as Array<{ type?: string; name?: string; text?: string; input?: Record<string, unknown> }>) {
      if (c.type === 'text' && typeof c.text === 'string') actions.push({ tool: 'text', command: '', body: c.text })
      else if (c.type === 'tool_use' && typeof c.name === 'string') {
        const input = c.input ?? {}
        const command = typeof input.command === 'string' ? input.command : ''
        actions.push({ tool: c.name, command, body: Object.values(input).filter((v): v is string => typeof v === 'string').join('\n') })
      }
    }
  }
  return story && start !== undefined ? { start, actions } : undefined
}

/** Per rules file: [threads that read it at or before their first trigger, threads that hit the trigger]. */
export function tally(threads: Transcript[], names: string[]): Map<string, [number, number]> {
  const counts = new Map<string, [number, number]>(names.map((n) => [n, [0, 0]]))
  for (const thread of threads) {
    const firstRead = new Map<string, number>()
    thread.actions.forEach((a, i) => {
      for (const name of rulesRead(a.command)) if (!firstRead.has(name)) firstRead.set(name, i)
    })
    for (const name of names) {
      const trigger = TRIGGERS[name]
      const at = trigger === undefined ? -1 : thread.actions.findIndex((a) => trigger(a))
      if (at < 0) continue
      const entry = counts.get(name)!
      entry[1] += 1
      if ((firstRead.get(name) ?? Infinity) <= at) entry[0] += 1
    }
  }
  return counts
}

export function defaultRoots(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string[] {
  if (env.CONDUCTOR_TRANSCRIPT_ROOTS) return env.CONDUCTOR_TRANSCRIPT_ROOTS.split(':').filter(Boolean)
  const roots = [join(home, '.claude', 'projects')]
  const swap = join(home, '.claude-swap-backup', 'sessions')
  if (existsSync(swap)) for (const acct of readdirSync(swap)) roots.push(join(swap, acct, 'projects'))
  return roots.filter((r) => existsSync(r))
}

/** Transcript files (not subagent files) whose last write is at or after `sinceMs`: a thread that started after `since` wrote after it. */
function candidateFiles(roots: string[], sinceMs: number): string[] {
  const files: string[] = []
  for (const root of roots) {
    let projects: string[]
    try {
      projects = readdirSync(root)
    } catch {
      continue
    }
    for (const project of projects) {
      let entries: string[]
      try {
        entries = readdirSync(join(root, project))
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.endsWith('.jsonl')) continue
        const file = join(root, project, entry)
        if (statSync(file).mtimeMs >= sinceMs) files.push(file)
      }
    }
  }
  return files
}

interface Args { since: number; sinceText: string; last: number; roots: string[] }

function parseArgs(argv: string[]): Args | undefined {
  let sinceText: string | undefined
  let last = 20
  const roots: string[] = []
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]]
    if (value === undefined) return undefined
    if (flag === '--since') sinceText = value
    else if (flag === '--last') last = Number(value)
    else if (flag === '--root') roots.push(value)
    else return undefined
  }
  const since = sinceText === undefined ? Number.NaN : Date.parse(sinceText)
  if (sinceText === undefined || Number.isNaN(since) || !/^\d{4}-\d{2}-\d{2}T/.test(sinceText) || !Number.isInteger(last) || last < 1) return undefined
  return { since, sinceText, last, roots: roots.length > 0 ? roots : defaultRoots() }
}

export function main(argv: string[], out: (text: string) => void, err: (text: string) => void): number {
  const args = parseArgs(argv)
  if (args === undefined) {
    err(USAGE)
    return 2
  }
  const files = candidateFiles(args.roots, args.since)
  const threads = files
    .flatMap((file) => {
      const parsed = parseTranscript(readFileSync(file, 'utf8'))
      return parsed === undefined || Date.parse(parsed.start) < args.since ? [] : [parsed]
    })
    .sort((a, b) => Date.parse(b.start) - Date.parse(a.start))
    .slice(0, args.last)
  const names = ruleNames()
  for (const [name, [read, hit]] of tally(threads, names)) out(`${name}: ${read} of ${hit}\n`)
  err(`sampled ${threads.length} story threads started at or after ${args.sinceText} (${files.length} transcripts written since)\n`)
  return 0
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(main(process.argv.slice(2), (t) => void process.stdout.write(t), (t) => void process.stderr.write(t)))
