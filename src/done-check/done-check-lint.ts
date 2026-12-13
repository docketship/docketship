// #1841: reads a story body and names each `cmd:` item that done-check could not run in a fresh checkout, so the author learns that
// before the PR opens. Text only: no command runs. The rules mirror the refusals in done-check.ts `prepareCommand`, plus two that
// need no machine (a `/Users` path, a `dist/` path with no build before it).
// #2118: the `unknown-command` rule passes a path-first command when a line outside the items names that path, because the story's PR adds the file.
// #2037: plus one rule that reads the machine: a first word that is no program on PATH and no path in the repo, which is how a prose span such as `Run the schema migration` reads.
// #4503: and one that reads the checkout's installed dependencies: a `pnpm exec <name>` that no declared dependency ships.
// #4738: and one that reads the repo's source: a script the item runs with no install, whose imports reach an npm package.
// #4774: and one that reads the item's prose: a search it says comes back empty, with no `exits 1` in the span.
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { BUILD_STEP_RE, doneWhenCmdFindings, findRefusedChanges, isDoneWhenItemLine, noMatchExitFindings, openQuote, openQuoteMessage, runsDoneCheck, runsUnbuiltDocketship, unreadCmdLineFindings, type RefusedChange } from '../core/done-when-items.js'
import { pnpmExecNames } from '../core/pnpm-exec.js'
import { reachedPackage, uninstalledScripts } from '../core/script-imports.js'
import { MACHINE_PATH_RE, findWrite, firstCommandWord, parseDoneCheckItems, repoBinsAt } from './done-check.js'
import { candidatesWithoutOverlap, missingOverlapMessage, type RelatedCandidate } from '../core/overlap.js'
import { ports, type GitHubPort } from '../ports/index.js'

export type DoneCheckLintRule = 'no-command' | 'names-done-check' | 'machine-path' | 'unbuilt-dist' | 'github-write' | RefusedChange['rule'] | 'placeholder' | 'unknown-command' | 'not-a-command' | 'unread-line' | 'open-quote' | 'later-span-not-run' | 'undeclared-program' | 'unbuilt-docketship' | 'uninstalled-import' | 'no-match-exit' | 'overlap'

/** What the lint reads from the machine and the checkout; a test injects fixed ones. */
export interface DoneCheckLintLookups {
  /** Whether `word` (no slash) names an executable file in a PATH directory. */
  onPath(word: string): boolean
  /** Whether a path with a slash exists, relative to the directory the lint runs in. */
  pathExists(p: string): boolean
  /** #4503: the bins the repo's declared dependencies ship; null when unknown, as before `pnpm install`. */
  repoBins(): ReadonlySet<string> | null
  /** #4738: the text of a file, relative to the directory the lint runs in; null when it cannot be read. */
  readFile(p: string): string | null
}

function isExecutableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function readText(file: string): string | null {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

function realLintLookups(): DoneCheckLintLookups {
  return {
    onPath: (word) => (ports().env.get('PATH') ?? '').split(path.delimiter).some((dir) => dir !== '' && isExecutableFile(path.join(dir, word))),
    pathExists: existsSync,
    repoBins: () => repoBinsAt('.'),
    readFile: readText,
  }
}

/** Words the shell runs itself, so no file backs them. */
const SHELL_WORDS = new Set(['cd', 'test', '[', '[[', 'export', 'set', 'unset', 'if', 'for', 'while', 'until', 'case', 'exit', 'true', 'false', ':', '.', 'source', 'type', 'command', 'read', 'eval', 'exec', 'wait', 'trap', 'ulimit', 'umask', 'alias', 'return', 'time', '!', '{', '(', '((', 'then', 'do'])
/** A first word the lint cannot judge from text: a substitution, a variable, a quote, a placeholder, a `~` or a `/Users` path (the `machine-path` rule's). */
const UNJUDGED_WORD_RE = /^(?:[$`"'(<~]|\/(?:Users|home)\/)/

/** #2118: the body with every `cmd:` and `journey:` bullet removed, which is the text where a story says what its PR adds. */
function bodyOutsideItems(body: string): string {
  return body.split(/\r\n|\r|\n/).filter((line) => !isDoneWhenItemLine(line)).join('\n')
}

/** The first command word of `command` when it is neither a shell word, an executable on PATH, nor an existing path; null otherwise. A path the story names outside its items (#2118) is a file its PR adds, so a checkout without it is no finding. */
function unknownCommandWord(command: string, lookups: DoneCheckLintLookups, named: string): string | null {
  const word = firstCommandWord(command)
  // docketship#4644: done-check puts a `docketship` shim on PATH (docketship#4175), so the word is no unknown command on a machine with no install; `unbuilt-docketship` judges whether the shim finds a build.
  if (word === null || word === 'docketship' || SHELL_WORDS.has(word) || UNJUDGED_WORD_RE.test(word)) return null
  if (!word.includes('/')) return lookups.onPath(word) ? null : word
  return lookups.pathExists(word) || named.includes(word.replace(/^\.\//, '')) ? null : word
}

export interface DoneCheckLintFinding {
  rule: DoneCheckLintRule
  /** The item as written, tag included. */
  item: string
  message: string
}

const DIST_PATH_RE = /(?:^|[\s'"=])(?:\.\/)?dist\//
const FILLED_PLACEHOLDER_RE = /<(?:pr|sha|head sha|merge sha)>/g

/** One finding per rule an item breaks. A `journey:` item is not read. */
export function lintDoneCheckItems(body: string, lookups: DoneCheckLintLookups = realLintLookups()): DoneCheckLintFinding[] {
  const findings: DoneCheckLintFinding[] = []
  const named = bodyOutsideItems(body)
  for (const item of parseDoneCheckItems(body)) {
    if (item.tag !== 'cmd') continue
    const flag = (rule: DoneCheckLintRule, message: string): void => void findings.push({ rule, item: item.text, message })
    const command = item.command
    if (command === null) {
      flag('no-command', 'the item has no command in backticks')
      continue
    }
    // docketship#4181: a later program span that no join word introduces is not run, and an item that reads passed without it.
    for (const span of item.skipped) flag('later-span-not-run', `the later span \`${span}\` starts with a known program and done-check will not run it: only \`and\`, \`then\`, \`&&\`, a comma or a semicolon before a span joins it to the command; join it with one of those, or drop its backticks`)
    // docketship#4179: done-check runs each joined command too, in order in one checkout, so an earlier command's build counts for a later one.
    let built = false
    let installed = false
    let missingInstall = false
    for (const [index, one] of [command, ...item.joined.map((j) => j.command)].entries()) {
      // docketship#4348: a literal backtick inside the command ends the code span, so done-check runs half of it and the shell stops at the open quote.
      const quote = openQuote(one)
      if (quote !== null) flag('open-quote', openQuoteMessage(one, quote, index > 0))
      for (const refused of findRefusedChanges(one)) flag(refused.rule, `the ${index === 0 ? '' : 'joined '}command ${refused.does}; done-check does not start it`)
      const placeholder = /<[A-Za-z][^<>\n]*>/.exec(one.replace(FILLED_PLACEHOLDER_RE, ''))
      if (placeholder !== null) flag('placeholder', `placeholder ${placeholder[0]} has no value before the merge`)
      const write = findWrite(one)
      if (write !== null) flag('github-write', `the command writes to GitHub or the tracker (${write}); an unattended run would repeat the write`)
      if (runsDoneCheck(one)) flag('names-done-check', 'the command runs done-check, which would recurse')
      const unknown = unknownCommandWord(one, lookups, named)
      if (unknown !== null) flag('unknown-command', `\`${one}\` starts with \`${unknown}\`, which is no program on PATH and no path in this repo and no path another line of the story names, so done-check would run prose as a command`)
      const execNames = pnpmExecNames(one)
      const bins = execNames.length > 0 ? lookups.repoBins() : null
      for (const name of bins === null ? [] : execNames.filter((n) => !bins.has(n))) {
        flag('undeclared-program', `\`${one}\` runs \`${name}\` through pnpm exec, and no dependency the repo declares ships a bin by that name; pnpm exec also finds a program on this machine's PATH, so it can run here and read \`not found\` on the PR`)
      }
      const machinePath = one.match(MACHINE_PATH_RE)?.[0]
      if (machinePath !== undefined) flag('machine-path', `path ${machinePath} exists on one machine only`)
      // docketship#4644: done-check's `docketship` shim runs the checkout's dist/cli.js, then ~/.local/bin/docketship, and exits 1 when neither exists (Studio has no installed copy).
      if (!built && !runsDoneCheck(one) && runsUnbuiltDocketship(one)) flag('unbuilt-docketship', 'the command runs `docketship`, and a fresh checkout has no dist/cli.js; on a machine with no installed docketship done-check exits 1 with "run pnpm build first". Put `pnpm install --frozen-lockfile --ignore-scripts && pnpm build &&` before it in the same command')
      const ran = uninstalledScripts(one, installed)
      installed = ran.installed
      // docketship#4738: one finding per item, since one install fixes every script it runs.
      for (const script of missingInstall ? [] : ran.scripts) {
        const reached = reachedPackage(script, lookups.readFile)
        if (reached === null) continue
        missingInstall = true
        flag('uninstalled-import', `\`${one}\` runs \`${script}\`, whose imports reach the npm package \`${reached.name}\` (imported by ${reached.file}), and a fresh checkout has no node_modules. Put \`pnpm install --frozen-lockfile --ignore-scripts &&\` before it in the same command`)
        break
      }
      built ||= BUILD_STEP_RE.test(one)
      if (DIST_PATH_RE.test(one) && !built) flag('unbuilt-dist', 'the command reads dist/, which a fresh checkout has not built; run `pnpm build` first in the same command')
    }
    for (const refused of item.knownBad === null ? [] : findRefusedChanges(item.knownBad)) flag(refused.rule, `the known-bad command ${refused.does}; done-check does not start it`)
  }
  // #4004: this lint has a checkout, so it hands `doneWhenCmdFindings` its repo-path check (#4002). A path the story names outside its items is a file its PR adds, as in `unknownCommandWord`. An item another rule flagged keeps that one finding.
  const flagged = new Set(findings.map((f) => f.item))
  const pathExists = (p: string): boolean => lookups.pathExists(p) || named.includes(p)
  const items = parseDoneCheckItems(body)
  for (const f of doneWhenCmdFindings(body, pathExists)) {
    const item = items[f.number - 1]
    if (item === undefined || flagged.has(item.text)) continue
    findings.push({ rule: 'not-a-command', item: item.text, message: f.message })
  }
  for (const f of noMatchExitFindings(body)) {
    const item = items[f.number - 1]
    if (item !== undefined) findings.push({ rule: 'no-match-exit', item: item.text, message: f.message })
  }
  for (const f of unreadCmdLineFindings(body)) findings.push({ rule: 'unread-line', item: f.line, message: f.message })
  return findings
}

const LINT_USAGE = 'usage: docketship done-check --lint <body-file> [--repo <owner/repo> --parent <epic number> [--number <issue number>]]\n'

/** #166: what `--repo` and `--parent` read: the candidates the `story related` lookup returns for the body. A test injects a fake `gh`. */
export interface LintOverlapIo {
  gh: Pick<GitHubPort, 'run'>
  now: Date
  out(text: string): void
  err(text: string): void
}

const realIo = async (): Promise<LintOverlapIo> => {
  const { ghPort } = await import('../producer/issue-graph/fetch.js')
  return { gh: ghPort, now: new Date(ports().clock.now()), out: (t) => void process.stdout.write(t), err: (t) => void process.stderr.write(t) }
}

/** #166: one `overlap` finding per candidate the body's `## Overlap` section does not name. */
export function overlapFindings(body: string, candidates: readonly RelatedCandidate[]): DoneCheckLintFinding[] {
  return candidatesWithoutOverlap(body, candidates).map((c) => ({ rule: 'overlap', item: `${c.pr ? 'PR ' : ''}#${c.number} "${c.title}" (${c.reason})`, message: missingOverlapMessage([c]) }))
}

/**
 * `docketship done-check --lint <body-file>`: prints one line per finding and exits 1 when there is one, 2 when the file cannot be read or the flags are wrong.
 * #166: with `--repo` and `--parent` it also runs the `story related` lookup for the body (`--number` leaves a filed story out of its own candidates) and reports each candidate the body's `## Overlap` section does not name.
 */
export async function lintMain(argv: string[], readBody: (file: string) => string, io?: LintOverlapIo): Promise<number> {
  const err = io?.err ?? ((t: string): void => void process.stderr.write(t))
  const out = io?.out ?? ((t: string): void => void process.stdout.write(t))
  const [file, ...flags] = argv
  const given = new Map<string, string>()
  for (let i = 0; i < flags.length; i += 2) {
    const flag = flags[i]
    const value = flags[i + 1]
    if ((flag !== '--repo' && flag !== '--parent' && flag !== '--number') || value === undefined) {
      err(LINT_USAGE)
      return 2
    }
    given.set(flag, value)
  }
  if (file === undefined || file.startsWith('--') || given.has('--repo') !== given.has('--parent') || (given.has('--number') && !given.has('--repo'))) {
    err(given.has('--repo') !== given.has('--parent') ? `--repo and --parent go together\n${LINT_USAGE}` : LINT_USAGE)
    return 2
  }
  const repo = given.get('--repo')
  const parent = /^#?(\d+)$/.exec(given.get('--parent') ?? '')
  const number = /^#?(\d+)$/.exec(given.get('--number') ?? '0')
  if (repo !== undefined && (!/^[^/\s]+\/[^/\s]+$/.test(repo) || parent === null || number === null)) {
    err(`--repo needs <owner/repo>, --parent and --number need an issue number\n${LINT_USAGE}`)
    return 2
  }
  let body: string
  try {
    body = readBody(file)
  } catch {
    err(`done-check --lint: cannot read ${file}\n${LINT_USAGE}`)
    return 2
  }
  const lookups = realLintLookups()
  const findings = lintDoneCheckItems(body, lookups)
  if (repo !== undefined && parent !== null && number !== null) {
    const real = io ?? (await realIo())
    try {
      const { lookupRelated } = await import('../cli/commands/story-related-cli.js')
      const found = await lookupRelated(real.gh, repo, { number: Number(number[1]) === 0 ? null : Number(number[1]), body, epic: Number(parent[1]) }, real.now)
      findings.push(...overlapFindings(body, found.candidates))
      if (found.failedSearches.length > 0) err(`done-check --lint: the related-story search failed for ${found.failedSearches.join(', ')}; the overlap check may miss a candidate\n`)
    } catch (error) {
      err(`done-check --lint: the related-story lookup failed (${error instanceof Error ? error.message.split('\n')[0] : String(error)}); the overlap check did not run\n`)
      return 2
    }
  }
  const usesPnpmExec = parseDoneCheckItems(body).some((item) => item.tag === 'cmd' && [item.command ?? '', ...item.joined.map((j) => j.command)].some((one) => pnpmExecNames(one).length > 0))
  if (usesPnpmExec && lookups.repoBins() === null) err('done-check --lint: pnpm exec names are not checked here; run pnpm install in the repo root, then lint again\n')
  for (const f of findings) out(`${f.rule}: ${f.message}\n  ${f.item}\n`)
  out(`${findings.length} ${findings.length === 1 ? 'finding' : 'findings'}\n`)
  return findings.length > 0 ? 1 : 0
}
