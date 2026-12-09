// docketship#3306: `docketship uninstall` reverses what setup and the launchd installers wrote: the launchd jobs (systemd units on Linux), the Claude hooks, the shipped skills and the `tailscale serve` entry for the hub.
// It leaves the config directory, the hub's state directory and (macOS) the log directory unless `--purge`, and it never touches a state store file outside the state directory or (Linux) the journal. docketship#5178: it removes the copy of docketship setup installed (`~/.local/share/docketship`).
// Every outside effect is injected; `src/adapters/uninstall-live.ts` supplies the real ones.
import { join } from 'node:path'
import { sha256 } from '../core/hooks-settings.js'
import { hooksFootprint, hooksMain, type HooksDeps } from '../hooks/install.js'
import { SYSTEMD_UNIT } from './hub-service.js'
import { removeManagedBlock, hasManagedBlock } from '../skills/claude-instructions.js'
import { LEGACY_SKILLS, readSkillsManifest, SHIPPED_SKILLS } from '../skills/install.js'

const USAGE = 'uninstall [--dry-run] [--purge] [--yes]'
const DEFAULT_HUB_PORT = 8977
const HUB_JOURNAL = `journalctl --user -u ${SYSTEMD_UNIT.replace(/\.service$/, '')}`

export interface ServiceFile {
  /** The launchd label or systemd unit name. */
  name: string
  path: string
}

export interface UninstallDeps {
  platform: NodeJS.Platform
  home: string
  /** The hooks module's deps: the uninstall runs `hooks uninstall` through them. */
  hooks: HooksDeps
  /** Where `docketship skills install` records the paths it wrote (docketship#3422). */
  skillsManifestPath: string
  /** The `com.docketship.*` launchd plists (`docketship-*.service` units on Linux) this machine has. */
  serviceFiles(): ServiceFile[]
  /** Unloads the job. A job that is not loaded makes launchctl and systemctl fail, and that is not an error here. */
  stopService(file: ServiceFile): Promise<void>
  /** Tells systemd to reread its unit files (Linux only). */
  reloadServices(): Promise<void>
  /** True when `path` exists, a dangling symlink included. */
  pathExists(path: string): boolean
  /** Removes a file, a symlink or a directory tree. */
  removePath(path: string): void
  /** The port the hub listens on, from the env file's `DOCKETSHIP_HUB_URL`; undefined when the file names none. */
  hubPort(): number | undefined
  /** True when `tailscale serve status` shows a mapping to a local service on `port`. */
  tailscaleServes(port: number): Promise<boolean>
  tailscaleUnserve(port: number): Promise<{ ok: true } | { ok: false; message: string }>
  configDir: string
  stateDir: string
  /** docketship#3305: where the launchd jobs log (`~/Library/Logs/docketship`). docketship#5215: undefined on Linux, where the units log to the journal. */
  logsDir: string | undefined
  /** docketship#5178: where setup installed its copy of docketship (`~/.local/share/docketship`). */
  installDir: string
  interactive: boolean
  confirm(question: string): Promise<boolean>
  out(line: string): void
  err(line: string): void
}

interface Flags {
  dryRun: boolean
  purge: boolean
  yes: boolean
}

function parseArgs(args: string[]): Flags | undefined {
  const flags: Flags = { dryRun: false, purge: false, yes: false }
  for (const arg of args) {
    if (arg === '--dry-run') flags.dryRun = true
    else if (arg === '--purge') flags.purge = true
    else if (arg === '--yes') flags.yes = true
    else return undefined
  }
  return flags
}

/** Runs the uninstall; the exit code is 0 when every step finished (or the answer was no) and 1 when a step failed. */
export async function uninstallMachine(args: string[], deps: UninstallDeps): Promise<number> {
  const flags = parseArgs(args)
  if (flags === undefined) {
    deps.err(`usage: docketship ${USAGE}`)
    return 2
  }
  if (deps.platform !== 'darwin' && deps.platform !== 'linux') {
    deps.err('docketship uninstall works on macOS and Linux only.')
    return 1
  }
  const services = deps.serviceFiles()
  const footprint = hooksFootprint(deps.hooks)
  const manifest = readSkillsManifest(deps.hooks.readText, deps.skillsManifestPath)
  const skills = [...new Set([...SHIPPED_SKILLS, ...LEGACY_SKILLS].map((name) => join(deps.home, '.claude', 'skills', name)).concat((manifest?.links ?? []).map((link) => link.path)))].filter((path) => deps.pathExists(path))
  const claudeMdPath = join(deps.home, '.claude', 'CLAUDE.md')
  const claudeMdBlock = hasManagedBlock(deps.hooks.readText(claudeMdPath))
  const copies = (manifest?.commands ?? []).filter((copy) => deps.pathExists(copy.path))
  const commands = copies.filter((copy) => sha256(deps.hooks.readText(copy.path) ?? '') === copy.sha256)
  const editedCommands = copies.filter((copy) => !commands.includes(copy))
  const port = deps.hubPort() ?? DEFAULT_HUB_PORT
  const served = await deps.tailscaleServes(port)
  const installed = deps.pathExists(deps.installDir)

  deps.out(flags.dryRun ? 'Dry run: docketship uninstall would remove these and changes nothing now.' : 'docketship uninstall will remove these:')
  deps.out(`${deps.platform === 'darwin' ? 'launchd jobs' : 'systemd units'}:`)
  for (const service of services) deps.out(`  ${service.name}  ${service.path}`)
  if (services.length === 0) deps.out('  (none)')
  deps.out('hooks:')
  const hooksInstalled = footprint.manifest !== undefined || footprint.links.length > 0
  if (hooksInstalled) {
    for (const entry of footprint.entries) deps.out(`  settings entry ${entry.event}${entry.matcher === undefined ? '' : ` (${entry.matcher})`} ${entry.command} in ${deps.hooks.settingsPath}`)
    for (const link of footprint.links) deps.out(`  link ${link.path}`)
  } else {
    deps.out('  (none)')
  }
  deps.out('skills:')
  for (const path of skills) deps.out(`  ${path}`)
  if (skills.length === 0) deps.out('  (none)')
  deps.out('CLAUDE.md instructions:')
  deps.out(claudeMdBlock ? `  remove docketship block from ${claudeMdPath}` : '  (none)')
  deps.out('slash commands:')
  for (const copy of commands) deps.out(`  ${copy.path}`)
  if (commands.length === 0) deps.out('  (none)')
  for (const copy of editedCommands) deps.out(`Kept, edited since install: ${copy.path}`)
  deps.out('tailscale serve:')
  deps.out(served ? `  the https mapping on port ${port}` : '  (none)')
  deps.out('installed copy of docketship:')
  deps.out(installed ? `  ${deps.installDir}` : '  (none)')
  const dirs = [deps.configDir, deps.stateDir, ...(deps.logsDir === undefined ? [] : [deps.logsDir])]
  if (flags.purge) {
    deps.out('purged (--purge):')
    for (const dir of dirs) deps.out(`  ${dir}`)
  } else {
    deps.out(`Kept (pass --purge to remove): ${dirs.join(', ')}. A state store file outside the state directory is never touched.`)
  }
  if (deps.logsDir === undefined) deps.out(`The services log to the systemd journal, which docketship does not remove. Read the hub's log with: ${HUB_JOURNAL}`)
  if (flags.dryRun) return 0

  if (!flags.yes) {
    if (!deps.interactive) {
      deps.err('This is not a terminal, so docketship cannot ask. Re-run with --yes to apply the plan above.')
      return 1
    }
    if (!(await deps.confirm('Remove these?'))) {
      deps.out('Nothing was changed.')
      return 0
    }
  }

  let failed = false
  const fail = (message: string): void => {
    failed = true
    deps.err(message)
  }
  for (const service of services) {
    await deps.stopService(service)
    deps.removePath(service.path)
    deps.out(`removed ${service.name}`)
  }
  if (services.length > 0 && deps.platform === 'linux') await deps.reloadServices()
  if (served) {
    const result = await deps.tailscaleUnserve(port)
    if (result.ok) deps.out(`removed the tailscale serve mapping on port ${port}`)
    else fail(`Could not remove the tailscale serve mapping on port ${port}: ${result.message}`)
  }
  const hooksCode = await hooksMain(['uninstall', '--yes'], deps.hooks)
  if (hooksCode !== 0) failed = true
  for (const path of skills) {
    deps.removePath(path)
    deps.out(`removed ${path}`)
  }
  if (claudeMdBlock) {
    const removal = removeManagedBlock(deps.hooks.readText(claudeMdPath))
    if (removal.deleteFile) deps.removePath(claudeMdPath)
    else if (removal.next !== undefined) deps.hooks.writeText(claudeMdPath, removal.next)
    deps.out(`removed docketship instructions from ${claudeMdPath}`)
  }
  for (const copy of commands) {
    deps.removePath(copy.path)
    deps.out(`removed ${copy.path}`)
  }
  deps.removePath(deps.skillsManifestPath)
  // Last: the services and skill links that ran it are gone, and this run may itself execute from it.
  if (installed) {
    deps.removePath(deps.installDir)
    deps.out(`removed ${deps.installDir}`)
  }
  if (flags.purge) {
    for (const dir of dirs) {
      deps.removePath(dir)
      deps.out(`removed ${dir}`)
    }
  }
  deps.out(failed ? 'docketship uninstall finished with errors; see above.' : 'docketship is uninstalled.')
  return failed ? 1 : 0
}
