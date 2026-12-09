// docketship#4780: which environment variables a shell command reads that its environment lacks. `psql "$DATABASE_URL"` with no DATABASE_URL tries the local socket and exits 2, which reads
// as failing code. A false report makes a passing item unrunnable, so every form this scan cannot judge reports nothing: a command that loads variables (`source`, `.`, `eval`, a heredoc),
// a name the command assigns itself, an expansion with a default (`${X:-y}`), and a name the command tests with `-n` or `-z`. Pure.

/** Names the shell itself sets, which no environment has to carry. */
const SHELL_NAMES = new Set([
  'BASH', 'BASH_REMATCH', 'BASH_SOURCE', 'BASH_VERSION', 'COLUMNS', 'DIRSTACK', 'EPOCHREALTIME', 'EPOCHSECONDS', 'EUID', 'FUNCNAME', 'GROUPS', 'HOSTNAME', 'HOSTTYPE', 'IFS', 'LINENO', 'LINES',
  'MACHTYPE', 'OLDPWD', 'OPTARG', 'OPTIND', 'OSTYPE', 'PIPESTATUS', 'PPID', 'PS4', 'PWD', 'RANDOM', 'REPLY', 'SECONDS', 'SHELL', 'SHLVL', 'SRANDOM', 'UID', '_',
])

const LOADS_VARIABLES_RE = /(?<!<)<<(?!<)|(?:^|[;&|({\n]|\b(?:then|do|else)\s)\s*(?:source|eval|\.)\s/
const ASSIGNED_RES = [/(?<=^|[\s;&|({])([A-Za-z_]\w*)\+?=/g, /\b(?:for|select)\s+([A-Za-z_]\w*)/g, /\bprintf\s+-v\s+([A-Za-z_]\w*)/g]
/** These builtins assign the names among their arguments. */
const ASSIGNING_BUILTIN_RE = /\b(?:read|mapfile|readarray|getopts)\b([^;&|)\n]*)/g
const TESTED_RE = /(?<=\s)-[nz]\s+"?\$\{?([A-Za-z_]\w*)/g

/** The `}` that closes the `${` at `open`, or the command's end. */
function closingBrace(command: string, open: number): number {
  let depth = 0
  for (let i = open; i < command.length; i += 1) {
    if (command[i] === '{') depth += 1
    else if (command[i] === '}' && (depth -= 1) === 0) return i
  }
  return command.length
}

/** The names the shell would expand: those outside single quotes, comments and backslash escapes, less each `${X:-y}` form. */
function expandedNames(command: string): { read: string[]; defaulted: string[] } {
  const read: string[] = []
  const defaulted: string[] = []
  // One frame per open quoting context: a `$(` inside double quotes quotes afresh. `parens` counts the plain `(` open in a frame, so its own `)` is told apart.
  const frames: Array<{ double: boolean; parens: number }> = [{ double: false, parens: 0 }]
  for (let i = 0; i < command.length; i += 1) {
    const frame = frames[frames.length - 1] as { double: boolean; parens: number }
    const char = command[i]
    if (char === '\\') i += 1
    else if (char === '$') {
      if (command[i + 1] === '(') {
        frames.push({ double: false, parens: 0 })
        i += 1
      } else if (!frame.double && command[i + 1] === "'") {
        const quoted = /^\$'(?:\\.|[^'\\])*'?/.exec(command.slice(i))
        i += (quoted?.[0].length ?? 2) - 1
      } else if (command[i + 1] === '{') {
        const [, prefix, name, operator] = /^\$\{([#!]?)([A-Za-z_]\w*)(:?[-=+]|\[)?/.exec(command.slice(i)) ?? []
        if (name !== undefined && prefix !== '!') {
          if (operator === undefined) read.push(name)
          else defaulted.push(name)
        }
        i = operator === undefined ? i + 1 : closingBrace(command, i + 1)
      } else {
        const name = /^\$([A-Za-z_]\w*)/.exec(command.slice(i))?.[1]
        if (name !== undefined) read.push(name)
        // `$$`, `$?`, `$1` and the like take the next character with them. A bare `$` (`"x$"`) takes none, so a closing quote stays.
        i += name?.length ?? (/^[$?!#@*\d-]$/.test(command[i + 1] ?? '') ? 1 : 0)
      }
    } else if (char === '"') {
      if (frame.double) frames.pop()
      else frames.push({ double: true, parens: 0 })
    } else if (!frame.double) {
      if (char === "'") {
        const end = command.indexOf("'", i + 1)
        i = end === -1 ? command.length : end
      } else if (char === '#' && /^[\s;&|(]?$/.test(command[i - 1] ?? '')) {
        const end = command.indexOf('\n', i)
        i = end === -1 ? command.length : end
      } else if (char === '(') frame.parens += 1
      else if (char === ')') {
        if (frame.parens > 0) frame.parens -= 1
        else if (frames.length > 1) frames.pop()
      }
    }
  }
  return { read, defaulted }
}

/** The variables `command` reads that `env` lacks, each once, in the order it first reads them. A variable set to the empty string is set. */
export function unsetVariables(command: string, env: Readonly<Record<string, string | undefined>>): string[] {
  if (LOADS_VARIABLES_RE.test(command)) return []
  const { read, defaulted } = expandedNames(command)
  const handled = new Set([...SHELL_NAMES, ...defaulted])
  for (const pattern of [...ASSIGNED_RES, TESTED_RE]) for (const match of command.matchAll(pattern)) handled.add(match[1] as string)
  for (const match of command.matchAll(ASSIGNING_BUILTIN_RE)) for (const word of (match[1] as string).match(/[A-Za-z_]\w*/g) ?? []) handled.add(word)
  return [...new Set(read)].filter((name) => !handled.has(name) && !Object.hasOwn(env, name))
}
