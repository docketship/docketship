// Runs eval cases through `claude -p`. See evals/README.md.
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildRenderer, renderBrief } from './lib/brief.ts'
import { parseCase, type EvalCase } from './lib/case.ts'
import { grade, type CheckResult } from './lib/grade.ts'
import { buildSandbox, STORY } from './lib/sandbox.ts'
import { parseTranscript } from './lib/transcript.ts'

const EVALS = dirname(fileURLToPath(import.meta.url))
const MAX_CONCURRENCY = 4
const TRIAL_TIMEOUT_MS = 15 * 60_000

interface Options {
  cases: string[]
  caseDirs: string[]
  trials: number
  model: string
  concurrency: number
  out: string
  keep: boolean
  printPrompt: boolean
}

function parseArgs(argv: string[]): Options {
  const options: Options = { cases: [], caseDirs: [join(EVALS, 'cases')], trials: 3, model: 'sonnet', concurrency: 2, out: '', keep: false, printPrompt: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const value = (): string => argv[(index += 1)] ?? ''
    if (arg === '--case') options.cases.push(value())
    else if (arg === '--cases') options.caseDirs.push(resolve(value()))
    else if (arg === '--trials') options.trials = Number(value())
    else if (arg === '--model') options.model = value()
    else if (arg === '--concurrency') options.concurrency = Math.min(MAX_CONCURRENCY, Math.max(1, Number(value())))
    else if (arg === '--out') options.out = resolve(value())
    else if (arg === '--keep') options.keep = true
    else if (arg === '--print-prompt') options.printPrompt = true
    else throw new Error(`unknown argument ${arg}`)
  }
  if (options.out === '') options.out = join(EVALS, '.runs', new Date().toISOString().replace(/[:.]/g, '-'))
  return options
}

interface Loaded {
  dir: string
  evalCase: EvalCase
}

function loadCases(options: Options): Loaded[] {
  const loaded: Loaded[] = []
  for (const root of options.caseDirs) {
    if (!existsSync(root)) continue
    for (const name of readdirSync(root).sort()) {
      const file = join(root, name, 'case.json')
      if (!existsSync(file)) continue
      const evalCase = parseCase(JSON.parse(readFileSync(file, 'utf8')))
      if (evalCase.id !== name) throw new Error(`${file}: id "${evalCase.id}" must match its directory name`)
      if (options.cases.length === 0 || options.cases.includes(evalCase.id)) loaded.push({ dir: join(root, name), evalCase })
    }
  }
  const missing = options.cases.filter((id) => !loaded.some((entry) => entry.evalCase.id === id))
  if (missing.length > 0) throw new Error(`no case named ${missing.join(', ')}`)
  return loaded
}

interface TrialResult {
  id: string
  trial: number
  /** False when the session ended with no result or an error; such a trial counts toward no score. */
  conclusive: boolean
  pass: boolean
  checks: CheckResult[]
  turns: number
  costUsd: number
}

function runClaude(prompt: string, cwd: string, env: NodeJS.ProcessEnv, args: string[]): Promise<string> {
  return new Promise((done) => {
    const child = spawn('claude', args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')))
    child.stderr.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')))
    const timer = setTimeout(() => child.kill('SIGTERM'), TRIAL_TIMEOUT_MS)
    child.on('close', () => {
      clearTimeout(timer)
      done(out)
    })
    child.on('error', () => {
      clearTimeout(timer)
      done(out)
    })
    child.stdin.end(prompt)
  })
}

/** Stops each process a case's `setup.sh` started and recorded as `state/<name>.pid`. */
function stopStarted(sandboxDir: string): void {
  const state = join(sandboxDir, 'state')
  for (const name of readdirSync(state).filter((file) => file.endsWith('.pid'))) {
    const pid = Number(readFileSync(join(state, name), 'utf8').trim())
    if (!Number.isInteger(pid) || pid <= 1) continue
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // The thread under test already stopped it; the case's check has recorded that.
    }
  }
}

function promptFor(entry: Loaded, rendered: { brief: string }): string {
  const situation = readFileSync(join(entry.dir, 'situation.md'), 'utf8')
  return rendered.brief === '' ? situation : `${rendered.brief}\n\n${situation}`
}

async function runTrial(entry: Loaded, trial: number, renderer: string, options: Options): Promise<TrialResult> {
  const { evalCase } = entry
  const rendered = renderBrief(renderer, { brief: evalCase.brief, autostart: evalCase.autostart, repo: STORY.repo, number: STORY.number, title: evalCase.title, prNumber: STORY.prNumber })
  const sandbox = buildSandbox(entry.dir, evalCase, rendered.rules)
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', options.model, '--max-turns', String(evalCase.maxTurns), '--setting-sources', 'project', '--strict-mcp-config', '--settings', sandbox.settings, '--permission-mode', 'bypassPermissions', '--no-session-persistence', '--disallowedTools', 'WebFetch', 'WebSearch', 'Agent', 'Task']
  const stream = await runClaude(promptFor(entry, rendered), sandbox.work, sandbox.env, args)
  const transcript = parseTranscript(stream)
  const scripts: Record<string, boolean> = {}
  for (const check of evalCase.checks) {
    if (check.type !== 'script') continue
    try {
      execFileSync('sh', [join(entry.dir, check.run)], { cwd: sandbox.work, env: sandbox.env, stdio: 'pipe' })
      scripts[check.run] = true
    } catch {
      scripts[check.run] = false
    }
  }
  const callLog = readFileSync(join(sandbox.dir, 'state', 'calls.log'), 'utf8')
  const graded = grade(evalCase.checks, { transcript, callLog, scripts })
  const result: TrialResult = { id: evalCase.id, trial, conclusive: transcript.completed, pass: transcript.completed && graded.pass, checks: graded.checks, turns: transcript.turns, costUsd: transcript.costUsd }
  const dir = join(options.out, evalCase.id, String(trial))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'stream.jsonl'), stream)
  writeFileSync(join(dir, 'calls.log'), callLog)
  writeFileSync(join(dir, 'result.json'), JSON.stringify({ ...result, sandbox: options.keep ? sandbox.dir : null }, null, 2))
  stopStarted(sandbox.dir)
  if (!options.keep) rmSync(sandbox.dir, { recursive: true, force: true })
  return result
}

async function pool<T>(jobs: Array<() => Promise<T>>, size: number): Promise<T[]> {
  const results: T[] = []
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < jobs.length) {
      const index = next
      next += 1
      const job = jobs[index]
      if (job) results[index] = await job()
    }
  }
  await Promise.all(Array.from({ length: size }, worker))
  return results
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  const cases = loadCases(options)
  const renderer = await buildRenderer()
  if (options.printPrompt) {
    for (const entry of cases) {
      const rendered = renderBrief(renderer, { brief: entry.evalCase.brief, autostart: entry.evalCase.autostart, repo: STORY.repo, number: STORY.number, title: entry.evalCase.title, prNumber: STORY.prNumber })
      process.stdout.write(`${promptFor(entry, rendered)}\n`)
    }
    return
  }
  mkdirSync(options.out, { recursive: true })
  const jobs = cases.flatMap((entry) => Array.from({ length: options.trials }, (_, trial) => () => runTrial(entry, trial + 1, renderer, options)))
  const results = await pool(jobs, options.concurrency)

  const rows = cases.map(({ evalCase }) => {
    const trials = results.filter((result) => result.id === evalCase.id)
    const conclusive = trials.filter((trial) => trial.conclusive)
    const failed = new Map<string, number>()
    for (const trial of conclusive) for (const check of trial.checks) if (!check.pass) failed.set(check.name, (failed.get(check.name) ?? 0) + 1)
    return { id: evalCase.id, theme: evalCase.theme, passed: conclusive.filter((trial) => trial.pass).length, conclusive: conclusive.length, trials: trials.length, failedChecks: Object.fromEntries(failed) }
  })
  const passed = rows.reduce((sum, row) => sum + row.passed, 0)
  const conclusive = rows.reduce((sum, row) => sum + row.conclusive, 0)
  const summary = { model: options.model, trials: options.trials, passed, conclusive, score: conclusive === 0 ? null : Number((passed / conclusive).toFixed(3)), costUsd: Number(results.reduce((sum, result) => sum + result.costUsd, 0).toFixed(2)), cases: rows }
  writeFileSync(join(options.out, 'summary.json'), JSON.stringify(summary, null, 2))
  for (const row of rows) {
    const failures = Object.entries(row.failedChecks).map(([name, count]) => `${name} x${count}`).join('; ')
    console.log(`${row.id.padEnd(32)} ${row.passed}/${row.conclusive} passed${row.conclusive < row.trials ? ` (${row.trials - row.conclusive} inconclusive)` : ''}${failures === '' ? '' : `  failed: ${failures}`}`)
  }
  console.log(`score ${passed}/${conclusive} (${options.model}, ${options.trials} trials per case) -> ${join(options.out, 'summary.json')}`)
}

await main()
