/**
 * docketship#2386: `docketship tailnet recover [--dry-run] [--json]` diagnoses the tailnet links to studio and mini and walks a ladder
 * (A `tailscale up`, B restart Tailscale.app by captured pid, C one tailnet-serve pass), stopping at the first step after which both answer.
 */
import { recover, type PeerHealth, type RecoverReport, type TailnetRecoverPorts } from '../../core/tailnet-recover.js'
import { ownerName } from '../../core/owner.js'

export type { TailnetRecoverPorts } from '../../core/tailnet-recover.js'

export interface TailnetIo {
  out(line: string): void
  err(line: string): void
}

const USAGE = 'usage: tailnet recover [--dry-run] [--json]'
const STEP_D = 'step D (manual): run t3_environment_link for each unreachable environment; links made before the outage may be stale'
const signIn = (): string => 'Tailscale needs login: ' + ownerName() + ' must sign in to Tailscale (the app menu, "Log in"). No step was taken.'
const STEP_TEXT = {
  A: 'step A: tailscale up',
  B: 'step B: wait up to 60 s, then restart Tailscale.app (terminate its captured pid, then open -a Tailscale)',
  C: 'step C: run the tailnet-serve job once',
} as const

function parse(args: readonly string[]): { dryRun: boolean; json: boolean } | null {
  const [sub, ...flags] = args
  if (sub !== 'recover') return null
  let dryRun = false
  let json = false
  for (const flag of flags) {
    if (flag === '--dry-run') dryRun = true
    else if (flag === '--json') json = true
    else return null
  }
  return { dryRun, json }
}

const peerLine = (peer: PeerHealth): string => {
  if (peer.offline) return `${peer.name}: offline (the tailnet reports it off; not a Tailscale fault on this machine)`
  if (peer.t3Down) return `${peer.name}: T3 down (https ${peer.https}; the tailnet path works, so restarting Tailscale here cannot help; start T3 on ${peer.name})`
  return `${peer.name}: ping ${peer.ping ? 'ok' : 'failed'}, https ${peer.https ?? 'unreachable'}`
}

function exitCode(report: RecoverReport): number {
  if (report.outcome === 'needs-login') return 3
  return report.outcome === 'not-recovered' ? 1 : 0
}

/** The step D line: the fixed instruction plus every peer whose T3 link this machine could not reach. */
function stepD(report: RecoverReport): string {
  const names = report.peers.filter((peer) => !peer.ok || peer.offline || peer.t3Down).map((peer) => peer.name)
  return names.length === 0 ? STEP_D : `${STEP_D}: ${names.join(', ')}`
}

function textLines(report: RecoverReport): string[] {
  const serve = `serve mappings: ${report.serveMappings ?? 'unknown'}`
  const diagnosis = [`BackendState: ${report.backendState}`, ...report.peers.map(peerLine), serve]
  if (report.outcome === 'healthy') return ['healthy', ...diagnosis]
  const lines = diagnosis
  if (report.outcome === 'needs-login') lines.push(signIn())
  if (report.outcome === 'dry-run' && report.wouldTake !== undefined) lines.push(`dry-run: would take ${STEP_TEXT[report.wouldTake]}`)
  for (const { step, result } of report.steps) lines.push(`step ${step}: ${result}`)
  if (report.outcome === 'recovered') lines.push('recovered')
  if (report.outcome === 'not-recovered') lines.push('not recovered: both peers must answer ping and https /health')
  if (report.outcome === 'peer-t3-down') lines.push('no step taken: the tailnet works and only a peer T3 server is down')
  lines.push(stepD(report))
  return lines
}

/** Returns the exit code: 0 healthy, a peer offline or its T3 down, recovered or dry run; 1 not recovered; 2 bad arguments; 3 Tailscale needs login. */
export async function tailnetMain(args: string[], io: TailnetIo, ports: TailnetRecoverPorts): Promise<number> {
  const parsed = parse(args)
  if (!parsed) {
    io.err(USAGE)
    return 2
  }
  const report = await recover(ports, { dryRun: parsed.dryRun })
  if (parsed.json) {
    io.out(JSON.stringify({ ...report, stepD: report.outcome === 'healthy' ? null : stepD(report) }))
  } else {
    for (const line of textLines(report)) io.out(line)
  }
  if (!parsed.dryRun) {
    const steps = report.steps.map((s) => s.step).join('+') || 'none'
    await ports.appendLog(`${ports.now().toISOString()} ${steps} ${report.outcome}`)
  }
  return exitCode(report)
}
