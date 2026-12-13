// docketship#133: the one readiness check list. `doctor`, `health`, `setup`, `join` and the hub each build a `ReadinessContext` from the probes they have and call `runReadiness`; a check whose
// probes the context lacks reads `n/a`. A check added to `READINESS_CHECKS` therefore runs on every surface that has its probes, and `--json` and `GET /api/system/readiness` key their results by `READINESS_IDS`.
import { errorMessage } from '../util/errors.js'
import { missingT3Columns, T3_READ_SCHEMA } from '../t3/read-schema.js'
import { compareT3Versions, SUPPORTED_T3, supportedT3Range } from '../t3/supported.js'
import { nodeSatisfies, type DoctorPasses, type DoctorProbes, type LiveComponent, type LiveProbes, type PassOutcome, type RegistryOutcome } from './probes.js'

/** `n/a`: the context holds no probe for the check. `skip`: the check ran and found nothing to do (optional, or not needed on this machine). `warn`: degraded, not failed. */
type ReadinessStatus = 'ok' | 'warn' | 'fail' | 'skip' | 'n/a'

export interface ReadinessResult {
  status: ReadinessStatus
  /** The text after `ok `, `skip ` or `fail ` on a line; for a failure it reads `<name>: <problem>`. */
  summary: string
  /** What the owner runs to clear a failure; null when nothing failed. */
  fix: string | null
  /** The lines a text surface prints for this check, when one line does not say enough (the registry pass prints one per tracker). */
  lines?: string[]
  /** What the surface that built this result prints beyond the line; `docketship health` keeps its structured component here. */
  data?: unknown
}

/** What a machine needs. A check the machine does not need reads `skip` where it would read `fail`. Every field defaults to true: a full install. */
export interface ReadinessExpect {
  t3: boolean
  claude: boolean
  tailscale: boolean
  githubApp: boolean
  stateStore: boolean
}

export interface ReadinessContext {
  machine?: DoctorProbes
  registry?: () => Promise<RegistryOutcome>
  /** docketship#135, #136, #137, #139: the repo-token, alias, hub-store, label and leak passes `doctor` runs after the registry pass. */
  passes?: DoctorPasses
  live?: LiveProbes
  expect?: Partial<ReadinessExpect>
}

export interface ReadinessReport {
  checkedAt: string
  results: Record<ReadinessId, ReadinessResult>
}

/** The ids, in the order a text surface prints them. */
const IDS = ['node', 'tailscale', 't3', 't3-database', 'claude', 'gh', 'github-app', 'state-store', 'agent-link', 'relay', 'registry', 'repo-token', 'aliases', 'mirror', 'labels', 'leak', 'store', 'hub', 'machines', 'merge-stalled'] as const
export type ReadinessId = (typeof IDS)[number]

export interface ReadinessCheck {
  id: ReadinessId
  run(ctx: ReadinessContext): Promise<ReadinessResult>
}

const NOT_RUN: ReadinessResult = { status: 'n/a', summary: 'no probe for this check in this run', fix: null }
const ok = (summary: string): ReadinessResult => ({ status: 'ok', summary, fix: null })
const skip = (summary: string): ReadinessResult => ({ status: 'skip', summary, fix: null })
const NO_CONFIG = 'no config found'

/** A problem is a failure on a machine that needs the thing and a skip on one that does not. */
function unmet(needed: boolean, name: string, problem: string, fix: string): ReadinessResult {
  return needed ? { status: 'fail', summary: `${name}: ${problem}`, fix } : skip(`${name}: ${problem} (not needed on this machine)`)
}

const expectOf = (ctx: ReadinessContext): ReadinessExpect => ({ t3: true, claude: true, tailscale: true, githubApp: true, stateStore: true, ...ctx.expect })

/** One check that reads the machine probes; `n/a` when the context has none. */
const onMachine = (run: (probes: DoctorProbes, expect: ReadinessExpect) => ReadinessResult | Promise<ReadinessResult>) => async (ctx: ReadinessContext): Promise<ReadinessResult> =>
  ctx.machine === undefined ? NOT_RUN : run(ctx.machine, expectOf(ctx))

async function t3Check(probes: DoctorProbes, expect: ReadinessExpect): Promise<ReadinessResult> {
  const range = supportedT3Range()
  if (probes.t3Url === undefined) return unmet(expect.t3, 't3', `no t3Url in the config (supported: ${range})`, 'run `docketship setup`')
  try {
    const env = await probes.t3Environment(probes.t3Url)
    const name = `t3 ${env.serverVersion}`
    if (env.orchestrationProtocolVersion !== SUPPORTED_T3.protocol) {
      return unmet(expect.t3, name, `reports protocol ${env.orchestrationProtocolVersion}; supported is ${range}`, `install a T3 Code in that range, or update docketship (T3 Code ${SUPPORTED_T3.testedVersion} is the tested build)`)
    }
    if (compareT3Versions(env.serverVersion, SUPPORTED_T3.minVersion) < 0) {
      return unmet(expect.t3, name, `is older than ${SUPPORTED_T3.minVersion}; supported is ${range}`, 'update T3 Code (`npx t3@latest --version` shows the latest)')
    }
    return ok(`${name}, protocol ${env.orchestrationProtocolVersion} (supported: ${range})`)
  } catch (error) {
    return unmet(expect.t3, `t3 ${probes.t3Url}`, `cannot read its environment: ${errorMessage(error)} (supported: ${range})`, 'start T3 Code, or correct t3Url in the config')
  }
}

function t3DatabaseCheck(probes: DoctorProbes, expect: ReadinessExpect): ReadinessResult {
  const range = supportedT3Range()
  let missing: string[]
  try {
    missing = missingT3Columns(probes.t3Columns)
  } catch (error) {
    return unmet(expect.t3, `t3-database ${probes.t3DbPath}`, `cannot open: ${errorMessage(error)}`, 'start T3 Code once so it creates its database, or set T3_STATE_DB')
  }
  if (missing.length > 0) return unmet(expect.t3, 't3-database', `missing ${missing.join(', ')} (supported: ${range})`, 'install a T3 Code in that range, or update docketship to a release that reads this T3')
  return ok(`t3-database ${Object.keys(T3_READ_SCHEMA).length} tables, ${Object.values(T3_READ_SCHEMA).flat().length} columns`)
}

/** `claude --version` and `gh auth status`: a program that must run and exit 0. */
const program = (name: 'claude' | 'gh', file: string, args: string[], fix: string, needed: (expect: ReadinessExpect) => boolean) => onMachine(async (probes, expect) => {
  try {
    const text = (await probes.run(file, args)).trim().split('\n')[0] ?? ''
    return ok(`${name}${name === 'claude' && text !== '' ? ` ${text}` : ''}`)
  } catch (error) {
    return unmet(needed(expect), name, errorMessage(error).split('\n')[0] ?? 'failed', fix)
  }
})

/** Maps what a surface read of a live component to a result: `up` is ok, `degraded` warn, `down` fail with the fix, `off` and `unknown` skip. */
function liveResult(id: string, component: LiveComponent, fix: string): ReadinessResult {
  const suffix = component.reason === null || component.reason === '' ? '' : `: ${component.reason}`
  const base = { summary: `${id} ${component.status}${suffix}`, ...(component.data === undefined ? {} : { data: component.data }) }
  if (component.status === 'up') return { status: 'ok', fix: null, ...base }
  if (component.status === 'degraded') return { status: 'warn', fix: null, ...base }
  if (component.status === 'down') return { status: 'fail', fix, ...base }
  return { status: 'skip', fix: null, ...base }
}

const onLive = (pick: (live: LiveProbes) => (() => Promise<LiveComponent>) | undefined, id: string, fix: string) => async (ctx: ReadinessContext): Promise<ReadinessResult> => {
  const probe = ctx.live === undefined ? undefined : pick(ctx.live)
  return probe === undefined ? NOT_RUN : liveResult(id, await probe(), fix)
}

/** A `doctor` pass that printed its own lines: a fault count above zero fails, a pass whose every line starts `skip ` skips, any other outcome is ok. `n/a` when the pass had nothing to run. */
const onPass = (pick: (passes: DoctorPasses) => (() => Promise<PassOutcome | null>) | undefined, id: string) => async (ctx: ReadinessContext): Promise<ReadinessResult> => {
  const pass = ctx.passes === undefined ? undefined : pick(ctx.passes)
  const outcome = pass === undefined ? null : await pass()
  if (outcome === null) return NOT_RUN
  if (outcome.failed > 0) return { status: 'fail', summary: `${id}: ${outcome.failed} failed`, fix: outcome.fix, lines: outcome.lines }
  if (outcome.lines.length > 0 && outcome.lines.every((line) => line.startsWith('skip '))) return { status: 'skip', summary: outcome.lines.join('; '), fix: null, lines: outcome.lines }
  return { status: 'ok', summary: `${id} found nothing to fix`, fix: null, lines: outcome.lines }
}

/** docketship#138: each `auto` PR row the hub's `merge-stalled` check named, one line per row with the reason its record carries. A lane hold (a stack, an update hold, a verify gate) 30 minutes past "Auto-merges at" reads here, and so do the 15-minute blockers (claim, lease, checks, conflict). */
const onStalledMerges = async (ctx: ReadinessContext): Promise<ReadinessResult> => {
  const probe = ctx.live?.stalledMerges
  if (probe === undefined) return NOT_RUN
  const stalled = await probe()
  if (stalled.length === 0) return ok('merge-stalled no auto PR sits past its merge time with a hold')
  return {
    status: 'fail',
    summary: `merge-stalled: ${stalled.length} auto PR${stalled.length === 1 ? '' : 's'} sit${stalled.length === 1 ? 's' : ''} past their merge time with a hold`,
    fix: 'clear the hold each line names (merge or close the PR it stacks on, wait out a branch update), or merge the PR by hand',
    lines: stalled.map((row) => `fail merge-stalled ${row.subject}: ${row.reason}`),
  }
}

const checks: Record<ReadinessId, (ctx: ReadinessContext) => Promise<ReadinessResult>> = {
  node: onMachine((probes) => {
    const name = `node ${probes.nodeVersion}`
    return probes.nodeRange !== undefined && !nodeSatisfies(probes.nodeVersion, probes.nodeRange) ? { status: 'fail', summary: `${name}: needs ${probes.nodeRange}`, fix: 'install a newer Node (nvm install 24)' } : ok(name)
  }),
  tailscale: onMachine(async (probes, expect) => {
    try {
      const status = JSON.parse(await probes.run('tailscale', ['status', '--json'])) as { Self?: { DNSName?: string } }
      const dns = status.Self?.DNSName?.replace(/\.$/, '')
      if (dns === undefined || dns === '') return unmet(expect.tailscale, 'tailscale', 'signed out, no tailnet name', 'run `tailscale up`')
      return ok(`tailscale hub URL https://${dns}/`)
    } catch (error) {
      return unmet(expect.tailscale, 'tailscale', errorMessage(error), 'install Tailscale (https://tailscale.com/download) and run `tailscale up`')
    }
  }),
  t3: onMachine(t3Check),
  't3-database': onMachine(t3DatabaseCheck),
  claude: program('claude', 'claude', ['--version'], 'install Claude Code (https://claude.com/claude-code)', (expect) => expect.claude),
  gh: program('gh', 'gh', ['auth', 'status'], 'install gh (brew install gh) and run `gh auth login`', () => true),
  'github-app': onMachine((probes, expect) => {
    const config = probes.config
    if (config === undefined) return unmet(expect.githubApp, 'github-app', NO_CONFIG, 'run `docketship setup`')
    return config.githubApp ? ok('github-app configured') : unmet(expect.githubApp, 'github-app', 'not configured', "run `docketship setup` to register this install's GitHub App")
  }),
  'state-store': onMachine((probes, expect) => {
    const config = probes.config
    if (config === undefined) return unmet(expect.stateStore, 'state-store', NO_CONFIG, 'run `docketship setup`')
    if (config.stateStore === 'sqlite' || config.stateStore === 'memory') return ok(`state-store ${config.stateStore}`)
    if (config.stateStore !== undefined) return unmet(expect.stateStore, 'state-store', 'the configured URL names a store the hub cannot open (sqlite: and memory: only)', 'set stateStore.url in the config to sqlite:<path>, or run `docketship setup`')
    return unmet(expect.stateStore, 'state-store', 'not configured', 'run `docketship setup`, or set stateStore.url in the config')
  }),
  'agent-link': onMachine((probes) =>
    probes.hubToken === 'set'
      ? ok('agent-link DOCKETSHIP_API_TOKEN or DOCKETSHIP_HUB_TOKEN is set')
      : skip('agent-link: neither DOCKETSHIP_API_TOKEN nor DOCKETSHIP_HUB_TOKEN is set (only a Mac that runs `docketship agent run` needs one)'),
  ),
  // A live read of the relay wins over the config's flag: it says whether the relay answers, which the flag cannot.
  relay: async (ctx) => {
    if (ctx.live?.relay !== undefined) return liveResult('relay', await ctx.live.relay(), 'check relay.url in the config and that the relay answers GET /health')
    if (ctx.machine === undefined) return NOT_RUN
    return ctx.machine.config?.relay === true ? ok('relay configured') : skip('relay: none configured (optional)')
  },
  registry: async (ctx) => {
    if (ctx.registry === undefined) return NOT_RUN
    const outcome = await ctx.registry()
    if (outcome.problem !== null) return { status: 'fail', summary: `registry: ${outcome.problem}`, fix: 'set registryPath in the config, or pass --registry <path>, and make the file a JSON array of projects', lines: [] }
    const failed = outcome.stale + outcome.unreadable + outcome.archived
    const fix = [
      outcome.stale > 0 ? 'run `docketship doctor --write` to rewrite each stale tracker to its canonical repo' : null,
      outcome.unreadable > 0 ? 'give the GitHub App installation or the gh login read access to each unreadable repo' : null,
      outcome.archived > 0 ? 'unarchive each archived repo, or remove its tracker from the registry' : null,
    ].filter((step) => step !== null).join('; ')
    const faults = [outcome.stale > 0 ? `${outcome.stale} stale` : null, outcome.unreadable > 0 ? `${outcome.unreadable} unreadable` : null, outcome.archived > 0 ? `${outcome.archived} archived` : null].filter((part) => part !== null).join(', ')
    return failed === 0
      ? { status: 'ok', summary: `registry ${outcome.lines.filter((line) => line.startsWith('ok ')).length} trackers resolve`, fix: null, lines: outcome.lines }
      : { status: 'fail', summary: `registry: ${faults}`, fix, lines: outcome.lines }
  },
  'repo-token': onPass((passes) => passes.repoToken, 'repo-token'),
  aliases: onPass((passes) => passes.aliases, 'aliases'),
  mirror: onPass((passes) => passes.mirror, 'mirror'),
  labels: onPass((passes) => passes.labels, 'labels'),
  leak: onPass((passes) => passes.leak, 'leak'),
  store: onLive((live) => live.store, 'store', "check the hub's state store file and the free disk space, then restart the hub"),
  hub: onLive((live) => live.hub, 'hub', 'start the hub (`docketship hub serve`, or the service `docketship setup` installs) and check DOCKETSHIP_HUB_URL'),
  machines: onLive((live) => live.machines, 'machines', 'start the agent on each unreachable machine (`docketship agent run`)'),
  'merge-stalled': onStalledMerges,
}

/** The one exported check list. */
export const READINESS_CHECKS: readonly ReadinessCheck[] = IDS.map((id) => ({ id, run: checks[id] }))
export const READINESS_IDS: readonly ReadinessId[] = IDS

/** Runs every check in order. A check that throws reads `fail`, so one broken probe does not hide the others. */
export async function runReadiness(ctx: ReadinessContext, now: () => Date): Promise<ReadinessReport> {
  const results = {} as Record<ReadinessId, ReadinessResult>
  for (const check of READINESS_CHECKS) {
    try {
      results[check.id] = await check.run(ctx)
    } catch (error) {
      results[check.id] = { status: 'fail', summary: `${check.id}: ${errorMessage(error)}`, fix: 'rerun `docketship doctor`; if it fails again, report it' }
    }
  }
  return { checkedAt: now().toISOString(), results }
}

/** The one line a result prints: `ok <summary>`, `skip <summary>`, `fail <summary>; fix: <fix>`; a warning starts `warning: `. Empty for `n/a`. */
function renderLine(result: ReadinessResult): string {
  if (result.status === 'n/a') return ''
  if (result.status === 'fail') return `fail ${result.summary}${result.fix === null ? '' : `; fix: ${result.fix}`}`
  if (result.status === 'warn') return `warning: ${result.summary}`
  return `${result.status} ${result.summary}`
}

/** The lines a text surface prints for a result: its own `lines` when it has them, else the one line; none for `n/a`. */
export function resultLines(result: ReadinessResult): string[] {
  if (result.lines !== undefined) return result.lines
  const line = renderLine(result)
  return line === '' ? [] : [line]
}

export interface FailedCheck {
  id: ReadinessId
  summary: string
  fix: string | null
}

/** Each check that failed, in list order. */
export function failedChecks(report: ReadinessReport): FailedCheck[] {
  return READINESS_IDS.flatMap((id) => {
    const result = report.results[id]
    return result.status === 'fail' ? [{ id, summary: result.summary, fix: result.fix }] : []
  })
}

/** What `setup` and `join` print when the list fails after their own steps passed: a header, one line per failed check with its fix, and the command that rechecks. Empty when nothing failed. */
export function failureReport(command: 'setup' | 'join', report: ReadinessReport): string[] {
  const failures = failedChecks(report)
  if (failures.length === 0) return []
  return [
    `docketship ${command} finished, but ${failures.length} readiness check${failures.length === 1 ? '' : 's'} failed:`,
    ...failures.map((failure) => `  - ${failure.summary}${failure.fix === null ? '' : `; fix: ${failure.fix}`}`),
    'Fix each one, then run docketship doctor to check again.',
  ]
}

/** What `setup` and `join` hand their readiness dependency: the hub address the machine reports to and what this machine needs. */
export interface ReadinessRequest {
  hubUrl: string
  expect: Partial<ReadinessExpect>
}
