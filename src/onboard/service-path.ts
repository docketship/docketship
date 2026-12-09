// docketship#5177: the PATH a hub or agent service runs with. A systemd user unit gets the manager's default PATH and a launchd job gets a bare one, so a `gh`, `t3` or `claude`
// installed under `~/.local/bin` or `/home/linuxbrew` was not found ("gh api user did not answer"). The PATH is the node directory, the directories where setup found node, gh, t3
// and claude, then the system directories, each once. Pure: `src/onboard/setup.ts` passes the found directories and the renderers write the line.

/** The system directories that follow the found ones. macOS keeps Homebrew's prefix, as the plist did before #5177. */
function systemDirs(platform: 'darwin' | 'linux', home: string): string[] {
  return platform === 'darwin'
    ? [`${home}/.local/bin`, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']
    : [`${home}/.local/bin`, '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']
}

/** The directory part of an absolute path (`/a/b/node` answers `/a/b`). */
const dirOf = (path: string): string => path.replace(/\/[^/]*$/, '') || '/'

/** The programs whose directories go on the service PATH. */
const PATH_PROGRAMS = ['node', 'gh', 't3', 'claude'] as const

/** The directories where `locate` found node, gh, t3 and claude, in that order, each once. */
export function foundDirs(locate: (name: string) => string | undefined): string[] {
  return [...new Set(PATH_PROGRAMS.flatMap((name) => { const found = locate(name); return found === undefined ? [] : [dirOf(found)] }))]
}

/** The service PATH: the node directory, then `pathDirs`, then the system directories, without repeats or empty entries. */
export function servicePath(platform: 'darwin' | 'linux', input: { nodePath: string; home: string; pathDirs?: readonly string[] }): string {
  const seen = new Set<string>()
  for (const dir of [dirOf(input.nodePath), ...(input.pathDirs ?? []), ...systemDirs(platform, input.home)]) if (dir !== '') seen.add(dir)
  return [...seen].join(':')
}

/** The `Environment=` line of a systemd unit: bare when the value has nothing systemd would split or expand, else double-quoted. `%` is doubled either way. */
export function systemdPathLine(path: string): string {
  const value = `PATH=${path}`.replace(/%/g, '%%')
  return /[\s"'\\]/.test(value) ? `Environment="${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : `Environment=${value}`
}

const unxml = (value: string): string => value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

/** The PATH a service file sets (a unit's `Environment=PATH=` line or a plist's `PATH` key), or undefined when it sets none. */
export function servicePathIn(content: string): string | undefined {
  const plist = /<key>PATH<\/key>\s*<string>([\s\S]*?)<\/string>/.exec(content)
  if (plist !== null) return unxml(plist[1] ?? '')
  const quoted = /^Environment="PATH=((?:[^"\\]|\\.)*)"$/m.exec(content)
  if (quoted !== null) return (quoted[1] ?? '').replace(/\\(.)/g, '$1').replace(/%%/g, '%')
  const bare = /^Environment=PATH=(.*)$/m.exec(content)
  return bare === null ? undefined : (bare[1] ?? '').replace(/%%/g, '%')
}
