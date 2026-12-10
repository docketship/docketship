// docketship#3305: `docketship update` installs the newest `alpha` from npm and restarts the hub and agent services this machine has.
// docketship#4051: the running process still holds the previous version's node flag lists, so after npm it runs the newly installed binary as `docketship update --refresh-services`, and that child rewrites stale service files and restarts the services.
// The develop-tracking updater (`launchd/update.ts`) stays a contributor mode. Every outside effect is injected; `src/adapters/update-live.ts` supplies the real ones.
import { LAUNCHD_LABEL as AGENT_LABEL, SYSTEMD_UNIT as AGENT_UNIT } from './agent-service.js'
import { LAUNCHD_LABEL as HUB_LABEL, SYSTEMD_UNIT as HUB_UNIT } from './hub-service.js'
import { planServiceRefresh, type ServiceName, type ServiceRewrite } from './service-refresh.js'

export interface UpdateDeps {
  platform: NodeJS.Platform
  /** The user id launchd's `gui/<uid>` domain takes. */
  uid: number
  /** Runs a program; `ok: false` carries the message to print. `stdout` is what the program printed, when the caller wants to relay it. */
  run(file: string, args: string[]): Promise<{ ok: true; stdout?: string } | { ok: false; message: string; stdout?: string }>
  /** Which service files this machine has. */
  servicesInstalled(): { hub: boolean; agent: boolean }
  /** The home directory the service files sit under. */
  home: string
  /** A service file's text, or undefined when there is no such file. */
  readFile(path: string): string | undefined
  /** Replaces a service file; `ok: false` carries the message to print. */
  writeFile(path: string, content: string, mode: number): { ok: true } | { ok: false; message: string }
  out(line: string): void
  err(line: string): void
}

const UPDATE_USAGE = 'update [--dry-run]'
const NPM_INSTALL = { file: 'npm', args: ['install', '-g', 'docketship@latest'] }
/** The flag the old process passes to the newly installed binary; it is not in `UPDATE_USAGE` because a person has no reason to type it. */
const REFRESH_FLAG = '--refresh-services'
const REFRESH_CHILD = { file: 'docketship', args: ['update', REFRESH_FLAG] }

interface Step {
  file: string
  args: string[]
  /** The service this step restarts; undefined for the npm install. */
  service?: ServiceName
  /** True: a non-zero exit is expected (booting out a job that is not loaded). */
  ignoreFailure?: true
}

function restartStep(platform: NodeJS.Platform, uid: number, service: 'hub' | 'agent'): Step {
  if (platform === 'darwin') {
    return { file: 'launchctl', args: ['kickstart', '-k', `gui/${uid}/${service === 'hub' ? HUB_LABEL : AGENT_LABEL}`], service }
  }
  return { file: 'systemctl', args: ['--user', 'restart', service === 'hub' ? HUB_UNIT : AGENT_UNIT], service }
}

/** The steps that make a service run its rewritten file. launchd keeps the job it loaded, so `kickstart` would restart the old definition; it needs `bootout` and `bootstrap`. systemd needs `daemon-reload` before `restart`. */
function reloadSteps(platform: NodeJS.Platform, uid: number, rewrite: ServiceRewrite): Step[] {
  if (platform === 'darwin') {
    return [
      { file: 'launchctl', args: ['bootout', `gui/${uid}`, rewrite.path], service: rewrite.service, ignoreFailure: true },
      { file: 'launchctl', args: ['bootstrap', `gui/${uid}`, rewrite.path], service: rewrite.service },
    ]
  }
  return [{ file: 'systemctl', args: ['--user', 'daemon-reload'], service: rewrite.service }, restartStep(platform, uid, rewrite.service)]
}

const line = (step: { file: string; args: string[] }): string => `${step.file} ${step.args.join(' ')}`

/** Runs the update; the exit code is 0 when npm installed the package and the new binary restarted every service. */
export async function updateMachine(args: string[], deps: UpdateDeps): Promise<number> {
  if (deps.platform !== 'darwin' && deps.platform !== 'linux') {
    deps.err('docketship update restarts services on macOS and Linux only.')
    return 1
  }
  const dryRun = args.includes('--dry-run')
  const refreshOnly = args.includes(REFRESH_FLAG)
  if (args.length !== new Set(args).size || args.some((arg) => arg !== '--dry-run' && arg !== REFRESH_FLAG)) {
    deps.err(`usage: docketship ${UPDATE_USAGE}`)
    return 2
  }
  if (refreshOnly) return refreshServices(deps, dryRun)
  if (dryRun) {
    deps.out('Dry run: docketship update would run these commands and changes nothing now.')
    deps.out(`  ${line(NPM_INSTALL)}`)
    deps.out(`  ${line(REFRESH_CHILD)}   (the newly installed docketship rewrites stale service files and restarts the services)`)
    return 0
  }
  const installed = await deps.run(NPM_INSTALL.file, NPM_INSTALL.args)
  if (!installed.ok) {
    deps.err(`${line(NPM_INSTALL)} failed: ${installed.message}`)
    deps.err('No service was restarted. Fix that, then run docketship update again.')
    return 1
  }
  deps.out('Installed the newest docketship alpha.')
  const refreshed = await deps.run(REFRESH_CHILD.file, REFRESH_CHILD.args)
  for (const text of (refreshed.stdout ?? '').split('\n')) if (text !== '') deps.out(text)
  if (refreshed.ok) return 0
  deps.err(`${line(REFRESH_CHILD)} failed: ${refreshed.message}`)
  deps.err('The services were not restarted from here. Run docketship update --refresh-services once the installed docketship starts.')
  return 1
}

/** The part of the update that depends on the node flag lists of the version that runs it: rewrite each stale service file, then reload or restart its service. The newly installed binary runs this. */
async function refreshServices(deps: UpdateDeps, dryRun: boolean): Promise<number> {
  const have = deps.servicesInstalled()
  const refresh = planServiceRefresh({ platform: deps.platform, home: deps.home, uid: deps.uid, services: have, read: deps.readFile })
  const rewriteOf = (service: ServiceName): ServiceRewrite | undefined => refresh.rewrites.find((r) => r.service === service)
  const present = (['hub', 'agent'] as const).filter((service) => have[service])
  const restartsOf = (service: ServiceName): Step[] => {
    const rewrite = rewriteOf(service)
    return rewrite === undefined ? [restartStep(deps.platform, deps.uid, service)] : reloadSteps(deps.platform, deps.uid, rewrite)
  }
  if (dryRun) {
    deps.out('Dry run: docketship update --refresh-services would run these commands and changes nothing now.')
    for (const service of present) {
      const rewrite = rewriteOf(service)
      if (rewrite !== undefined) deps.out(`  rewrite ${rewrite.path} (node flags: ${rewrite.old.join(' ') || 'none'} -> ${rewrite.next.join(' ')})`)
      for (const step of restartsOf(service)) deps.out(`  ${line(step)}`)
    }
    deps.out(`Service files: ${refresh.rewrites.length} would change, ${refresh.unreadable.length} would remain stale.`)
    return 0
  }
  let failed = 0
  let rewrote = 0
  let stale = refresh.unreadable.length
  const restarted: string[] = []
  for (const service of present) {
    let steps = restartsOf(service)
    const rewrite = rewriteOf(service)
    if (rewrite !== undefined) {
      const written = deps.writeFile(rewrite.path, rewrite.content, rewrite.mode)
      if (written.ok) rewrote += 1
      else {
        failed += 1
        stale += 1
        deps.err(`Could not rewrite ${rewrite.path}: ${written.message}. The ${service} service restarts from the old file.`)
        steps = [restartStep(deps.platform, deps.uid, service)]
      }
    }
    let ok = true
    for (const step of steps) {
      const result = await deps.run(step.file, step.args)
      if (!result.ok && step.ignoreFailure !== true) {
        ok = false
        failed += 1
        deps.err(`${line(step)} failed for the ${service} service: ${result.message}`)
        break
      }
    }
    if (ok) restarted.push(service)
  }
  deps.out(restarted.length === 0 && failed === 0 ? 'This machine has no docketship service to restart.' : `Restarted: ${restarted.join(', ') || 'nothing'}.`)
  if (rewrote > 0 || stale > 0) deps.out(`Service files: rewrote ${rewrote}, ${stale} remain stale.`)
  return failed === 0 ? 0 : 1
}
