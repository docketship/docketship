// docketship#4036: `docketship update` rewrites an installed hub or agent service file whose node flags differ from `HUB_NODE_FLAGS` / `AGENT_NODE_FLAGS`, so a machine that joined or ran setup before #4034 gets the heap flags without rerunning `join`.
// Pure: it reads the arguments out of the old file (node path, cli path, hub URL or port), renders the whole file through the same renderer `join` and `setup` use, and answers which files differ. `src/onboard/update.ts` writes and reloads them.
import { AGENT_NODE_FLAGS, planAgentService } from './agent-service.js'
import { HUB_NODE_FLAGS, planHubService } from './hub-service.js'
import { servicePathIn } from './service-path.js'

export type ServiceName = 'hub' | 'agent'

/** A service file to write: `old` and `next` are the node flags before and after, for the line a dry run prints. */
export interface ServiceRewrite {
  service: ServiceName
  path: string
  content: string
  mode: number
  old: readonly string[]
  next: readonly string[]
}

interface ServiceRefresh {
  rewrites: ServiceRewrite[]
  /** Service files that exist and could not be read back into arguments; update leaves them as they are. */
  unreadable: string[]
}

interface ServiceRefreshInput {
  platform: NodeJS.Platform
  home: string
  uid: number
  /** The services this machine has. */
  services: Record<ServiceName, boolean>
  /** A service file's text, or undefined when there is no such file. */
  read(path: string): string | undefined
}

const unxml = (value: string): string => value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

/** The inverse of `systemdWord`: double-quoted words with `\\`, `\"` and `%%` unescaped. */
function systemdWords(execStart: string): string[] | undefined {
  const words: string[] = []
  const re = /"((?:[^"\\]|\\.)*)"/g
  let rest = execStart.trim()
  while (rest.length > 0) {
    re.lastIndex = 0
    const match = re.exec(rest)
    if (match === null || match.index !== 0) return undefined
    words.push((match[1] ?? '').replace(/\\(.)/g, '$1').replace(/%%/g, '%'))
    rest = rest.slice(match[0].length).trim()
  }
  return words
}

/** The program and arguments a plist (`ProgramArguments`) or unit (`ExecStart=`) starts, or undefined when the file has neither. */
function serviceArguments(platform: NodeJS.Platform, content: string): string[] | undefined {
  if (platform === 'darwin') {
    const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(content)
    if (array === null) return undefined
    return [...(array[1] ?? '').matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => unxml(m[1] ?? ''))
  }
  const line = /^ExecStart=(.*)$/m.exec(content)
  return line === null ? undefined : systemdWords(line[1] ?? '')
}

interface Parsed {
  nodePath: string
  flags: string[]
  cliPath: string
  /** The words after the subcommand: `--hub <url>` for the agent, `--port <n> --allow-commands` for the hub. */
  tail: string[]
}

/** Splits `<node> <flags> <cli> <command words>` where `command` names the subcommand that starts the tail. */
function parseArguments(args: string[], command: readonly string[]): Parsed | undefined {
  const at = args.findIndex((_, i) => i > 0 && command.every((word, k) => args[i + 1 + k] === word))
  if (at < 1) return undefined
  return { nodePath: args[0] ?? '', flags: args.slice(1, at), cliPath: args[at] ?? '', tail: args.slice(at + 1 + command.length) }
}

const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((flag, i) => flag === b[i])

export function planServiceRefresh(input: ServiceRefreshInput): ServiceRefresh {
  const { platform, home, uid } = input
  const rewrites: ServiceRewrite[] = []
  const unreadable: string[] = []
  const consider = (service: ServiceName, path: string | undefined, rewrite: (args: string[], pathDirs: string[] | undefined) => { parsed: Parsed; content: string; mode: number; next: readonly string[] } | undefined): void => {
    if (path === undefined) return
    const text = input.read(path)
    if (text === undefined) return
    const args = serviceArguments(platform, text)
    // docketship#5177: the file's PATH goes back through the renderer, so the directories setup found survive the rewrite.
    const built = args === undefined ? undefined : rewrite(args, servicePathIn(text)?.split(':'))
    if (built === undefined) {
      unreadable.push(path)
      return
    }
    if (!same(built.parsed.flags, built.next)) rewrites.push({ service, path, content: built.content, mode: built.mode, old: built.parsed.flags, next: built.next })
  }

  if (input.services.hub) {
    const probe = planHubService(platform, { nodePath: '', cliPath: '', port: 0, home, uid })
    consider('hub', probe.ok ? probe.files[0]?.path : undefined, (args, pathDirs) => {
      const parsed = parseArguments(args, ['hub', 'serve'])
      const port = parsed !== undefined && parsed.tail[0] === '--port' ? Number(parsed.tail[1]) : Number.NaN
      if (parsed === undefined || !Number.isInteger(port)) return undefined
      // docketship#5177: `--host <address>` follows the port when setup bound the hub to the LAN.
      const host = parsed.tail[2] === '--host' ? parsed.tail[3] : undefined
      const plan = planHubService(platform, { nodePath: parsed.nodePath, cliPath: parsed.cliPath, port, host, home, uid, ...(pathDirs === undefined ? {} : { pathDirs }) })
      const file = plan.ok ? plan.files[0] : undefined
      return file === undefined ? undefined : { parsed, content: file.content, mode: file.mode, next: HUB_NODE_FLAGS }
    })
  }
  if (input.services.agent) {
    const probe = planAgentService(platform, { nodePath: '', cliPath: '', hubUrl: '', home, uid })
    consider('agent', probe.ok ? probe.files[0]?.path : undefined, (args, pathDirs) => {
      const parsed = parseArguments(args, ['agent', 'run'])
      const hubUrl = parsed !== undefined && parsed.tail[0] === '--hub' ? parsed.tail[1] : undefined
      if (parsed === undefined || hubUrl === undefined) return undefined
      const harnessIdx = parsed.tail.indexOf('--harness')
      const harnessRaw = harnessIdx >= 0 ? parsed.tail[harnessIdx + 1] : undefined
      const harness = harnessRaw === 'claude-code' || harnessRaw === 't3' ? harnessRaw : undefined
      const plan = planAgentService(platform, { nodePath: parsed.nodePath, cliPath: parsed.cliPath, hubUrl, home, uid, ...(pathDirs === undefined ? {} : { pathDirs }), ...(harness === undefined ? {} : { harness }) })
      const file = plan.ok ? plan.files[0] : undefined
      return file === undefined ? undefined : { parsed, content: file.content, mode: file.mode, next: AGENT_NODE_FLAGS }
    })
  }
  return { rewrites, unreadable }
}
