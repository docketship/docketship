// docketship#4738: which repo scripts a command runs before any `pnpm install`, and whether a script's imports reach an npm package.
// done-check runs a `cmd:` item in a checkout with no node_modules, so such a script exits with `Cannot find package`. Pure: no I/O.
import { isBuiltin } from 'node:module'
import path from 'node:path'
import { programCommands } from './pnpm-exec.js'

const INSTALLERS: ReadonlySet<string> = new Set(['pnpm', 'npm', 'yarn'])
const INSTALL_VERBS: ReadonlySet<string> = new Set(['install', 'i', 'ci'])
/** `node` flags after which no argument is a script. */
const INLINE_FLAGS: ReadonlySet<string> = new Set(['-e', '--eval', '-p', '--print'])
/** `node` flags whose value is the next word. */
const VALUE_FLAGS: ReadonlySet<string> = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions', '--env-file', '--input-type', '--title', '--test-reporter', '--test-reporter-destination'])
const SCRIPT_RE = /\.[cm]?[jt]sx?$/

/** A relative path to a source file the repo can hold: no variable or glob, and not install or build output. */
const isRepoScript = (word: string): boolean => SCRIPT_RE.test(word) && !/^\/|[$*<~]|(?:^|\/)(?:node_modules|dist)\//.test(word)

function nodeScript(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const word = args[i] as string
    if (INLINE_FLAGS.has(word)) return null
    if (VALUE_FLAGS.has(word)) i++
    else if (!word.startsWith('-')) return isRepoScript(word) ? word : null
  }
  return null
}

/**
 * The repo scripts `command` runs with no install before them, and whether the checkout has had an install once the command ends.
 * `installed` says an earlier command of the same item installed. A script is `node <path>` or a path run as the program. Not judged:
 * a script run through `pnpm`, and anything after a `cd`.
 */
export function uninstalledScripts(command: string, installed: boolean): { scripts: string[]; installed: boolean } {
  const scripts: string[] = []
  for (const [program = '', ...args] of programCommands(command)) {
    if (program === 'cd' || program === 'pushd') break
    if (INSTALLERS.has(program)) installed ||= INSTALL_VERBS.has(args.find((word) => !word.startsWith('-')) ?? '')
    const script = program === 'node' ? nodeScript(args) : program.includes('/') && isRepoScript(program) ? program : null
    if (!installed && script !== null) scripts.push(path.posix.normalize(script))
  }
  return { scripts, installed }
}

/** A block comment that starts its line. A `/*` inside a string such as a glob starts no line. */
const BLOCK_COMMENT_RE = /^[ \t]*\/\*[\s\S]*?\*\//gm
/** The module names a source file loads. `import type` and `export type` load nothing; a `typeof import()` type has no `await`. */
const LOAD_RES: readonly RegExp[] = [
  /^[ \t]*(?:import|export)\b(?!\s+type\s+(?!from\b))[^'"`;=()]*?\bfrom\s*['"]([^'"\n]+)['"]/gm,
  /^[ \t]*import\s*['"]([^'"\n]+)['"]/gm,
  /(?<!\/\/[^\n]*)(?:\bawait\s+import|\brequire)\(\s*['"]([^'"\n]+)['"]/g,
]

/** `.js` names its `.ts` source in this repo's imports, and a bundler or a resolve hook follows it. */
function candidates(file: string): string[] {
  const typed = file.replace(/\.([cm]?)js(x?)$/, '.$1ts$2')
  return [file, typed, `${file}.ts`, `${file}.js`, `${file}/index.ts`, `${file}/index.js`]
}

/** A name node resolves from node_modules: no path, no `#` or `@/` alias, no `node:` or other scheme, no builtin. */
const isPackageName = (name: string): boolean => !/^(?:[./#~]|@\/)|:/.test(name) && !isBuiltin(name)

/**
 * The first npm package `script`'s imports reach through the repo's own files, and the file that imports it; null when they reach none.
 * `read` takes a path under the repo root and returns the file's text, or null; a file it cannot read adds nothing.
 */
export function reachedPackage(script: string, read: (file: string) => string | null): { name: string; file: string } | null {
  const queue = [script]
  const seen = new Set(queue)
  for (const file of queue) {
    const source = read(file)?.replace(BLOCK_COMMENT_RE, '')
    if (source === undefined) continue
    for (const name of LOAD_RES.flatMap((re) => [...source.matchAll(re)].map((m) => m[1] as string))) {
      if (isPackageName(name)) return { name: name.split('/').slice(0, name.startsWith('@') ? 2 : 1).join('/'), file }
      if (!name.startsWith('.')) continue
      const next = candidates(path.posix.join(path.posix.dirname(file), name)).find((c) => read(c) !== null)
      if (next !== undefined && !seen.has(next)) {
        seen.add(next)
        queue.push(next)
      }
    }
  }
  return null
}
