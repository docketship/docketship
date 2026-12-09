// docketship#4503: which programs a command runs through `pnpm exec`, and which bins a repo's declared dependencies ship. `pnpm exec`
// falls back to PATH, so a machine-wide program works where a `cmd:` item is written and is `not found` where done-check runs it. Pure: no I/O.
import { z } from 'zod'

/** Words that can stand before the program a segment runs. */
const LEADING_WORDS: ReadonlySet<string> = new Set(['!', '{', 'if', 'elif', 'then', 'else', 'while', 'until', 'do', 'time', 'env', 'command', 'exec'])
const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/

/** The words of each simple command in `command`, quotes removed. A quoted `;` or `|` splits nothing; `$(...)` is its own command, even inside double quotes. */
function simpleCommands(command: string): string[][] {
  const done: string[][] = []
  let words: string[] = []
  let word: string | null = null
  let quote: string | null = null
  const outer: Array<{ words: string[]; word: string | null; quote: string | null }> = []
  const endWord = (): void => {
    if (word !== null) words.push(word)
    word = null
  }
  const endCommand = (): void => {
    endWord()
    if (words.length > 0) done.push(words)
    words = []
  }
  for (let i = 0; i < command.length; i++) {
    const c = command[i] as string
    if (quote === "'") {
      if (c === "'") quote = null
      else word = (word ?? '') + c
    } else if (c === '\\') {
      word = (word ?? '') + (command[++i] ?? '')
    } else if (c === '$' && command[i + 1] === '(') {
      outer.push({ words, word: `${word ?? ''}$`, quote })
      words = []
      word = null
      quote = null
      i++
    } else if (quote === '"') {
      if (c === '"') quote = null
      else word = (word ?? '') + c
    } else if (c === '"' || c === "'") {
      quote = c
      word ??= ''
    } else if (c === ')' && outer.length > 0) {
      endCommand()
      ;({ words, word, quote } = outer.pop() as (typeof outer)[number])
    } else if (';&|()\n'.includes(c)) endCommand()
    else if (/\s/.test(c)) endWord()
    else if (c === '#' && word === null) {
      while (i + 1 < command.length && command[i + 1] !== '\n') i++
    } else word = (word ?? '') + c
  }
  endCommand()
  return done
}

/** `words` from the program on: assignments, shell keywords, `nice` and `timeout` with their arguments removed. */
function fromProgram(words: readonly string[]): readonly string[] {
  let i = 0
  for (;;) {
    const word = words[i]
    if (word === undefined) return []
    if (ASSIGNMENT_RE.test(word) || LEADING_WORDS.has(word)) i++
    else if (word === 'nice') i += words[i + 1] === '-n' ? 3 : /^-\d+$/.test(words[i + 1] ?? '') ? 2 : 1
    else if (word === 'timeout') {
      i++
      while (words[i]?.startsWith('-') === true) i += words[i] === '-k' || words[i] === '-s' ? 2 : 1
      i++
    } else return words.slice(i)
  }
}

/** Each simple command in `command`, from its program word on. */
export const programCommands = (command: string): ReadonlyArray<readonly string[]> => simpleCommands(command).map(fromProgram)

/**
 * The program names `command` runs as `pnpm exec <name>` from the checkout root. Not judged: a `pnpm` or `pnpm exec` flag (`--dir`, `-r`)
 * and anything after a `cd`, since another package's bins apply there; a path or a variable; and the `pnpm <name>` shorthand, which also runs a script.
 */
export function pnpmExecNames(command: string): string[] {
  const names: string[] = []
  for (const [program, verb, ...rest] of programCommands(command)) {
    if (program === 'cd' || program === 'pushd') break
    if (program !== 'pnpm' || verb !== 'exec') continue
    const name = rest[0] === '--' ? rest[1] : rest[0]
    if (name !== undefined && !name.startsWith('-') && !/[/$<*]/.test(name)) names.push(name)
  }
  return names
}

const DependenciesSchema = z.record(z.string(), z.unknown()).default({})
const RuntimeSchema = z.object({ name: z.string() })
const RootManifestSchema = z.object({
  dependencies: DependenciesSchema,
  devDependencies: DependenciesSchema,
  optionalDependencies: DependenciesSchema,
  devEngines: z.object({ runtime: z.union([RuntimeSchema, z.array(RuntimeSchema)]).optional() }).optional(),
})
const DependencyManifestSchema = z.object({ name: z.string().optional(), bin: z.union([z.string(), z.record(z.string(), z.string())]).optional() })

function parseManifest<T>(schema: z.ZodType<T>, text: string | null): T | null {
  if (text === null) return null
  try {
    return schema.parse(JSON.parse(text))
  } catch {
    return null
  }
}

/**
 * Every bin the root `package.json`'s dependencies ship, plus the runtime `devEngines` names (pnpm installs it). `read` takes a path under
 * the repo root and returns the file's text, or null. Null when the answer is unknown: no readable `package.json`, or a required dependency
 * that is not installed. An optional dependency that is not installed ships nothing here.
 */
export function declaredBins(read: (file: string) => string | null): ReadonlySet<string> | null {
  const root = parseManifest(RootManifestSchema, read('package.json'))
  if (root === null) return null
  const runtime = root.devEngines?.runtime ?? []
  const bins = new Set((Array.isArray(runtime) ? runtime : [runtime]).map((r) => r.name))
  const required = { ...root.dependencies, ...root.devDependencies }
  for (const dependency of Object.keys({ ...required, ...root.optionalDependencies })) {
    const manifest = parseManifest(DependencyManifestSchema, read(`node_modules/${dependency}/package.json`))
    if (manifest === null) {
      if (dependency in required && !(dependency in root.optionalDependencies)) return null
      continue
    }
    if (typeof manifest.bin === 'string') bins.add((manifest.name ?? dependency).replace(/^@[^/]+\//, ''))
    else for (const name of Object.keys(manifest.bin ?? {})) bins.add(name)
  }
  return bins
}

const PNPM_NOT_FOUND_NAME_RE = /Command "([^"]+)" not found/

/** The program pnpm's `output` says it did not find, when `command` runs it through `pnpm exec` and `bins` (known) lacks it; null otherwise. */
export function missingUndeclaredProgram(command: string, output: string, bins: ReadonlySet<string> | null): string | null {
  const name = PNPM_NOT_FOUND_NAME_RE.exec(output)?.[1]
  return name !== undefined && bins !== null && !bins.has(name) && pnpmExecNames(command).includes(name) ? name : null
}
