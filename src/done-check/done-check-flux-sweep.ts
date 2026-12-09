// docketship#4442: `scripts/flux-ctl up` starts a flux stack (an API process, a web process and a postgres container labelled `flux-ctl.worktree`) from a
// `done-check` scratch worktree, and only `flux-ctl down` stops it. A run killed before its `finally` never calls `down`, and the scratch dir is then
// removed (#1690's sweep, or the OS), so `scripts/flux-ctl down` has nowhere to run. This sweep stops what a stack left behind: every process that runs from,
// and every container labelled with, a `done-check-*` scratch dir that no longer exists. A stack of any other folder (a thread's own worktree) is never touched.
import { errorMessage } from '../util/errors.js'

/** A `done-check` scratch dir in a path: `<tmp>/done-check-XXXXXX` (a PR head) or `<tmp>/done-check-at-XXXXXX` (a merge sha). */
const SCRATCH_SEGMENT_RE = /(?:^|\/)done-check-(?:at-)?[A-Za-z0-9]+(?=\/|$)/
const SCRATCH_WT_RE = /(\/\S*\/done-check-(?:at-)?[A-Za-z0-9]+)\/wt(?=\/|$)/
const PS_ROW_RE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/

export interface FluxStackSweepDeps {
  /** Runs a program and returns its stdout; rejects when it exits non-zero or does not start. */
  run(file: string, args: readonly string[]): Promise<{ stdout: string }>
  /** Sends SIGTERM to `pid`, or to the process group `pid` leads when `group` is true. */
  terminate(pid: number, group: boolean): void
  pathExists(path: string): boolean
  warn(message: string): void
}

interface FluxStackSweepResult {
  /** The pids sent SIGTERM. */
  stoppedPids: number[]
  /** The ids of the containers removed with their volumes. */
  removedContainers: string[]
}

interface Candidate {
  pid: number
  pgid: number
}

/** The processes whose executable or script (the first two words of the command) sits in a done-check `wt` dir that is gone. */
function orphanedProcesses(psOutput: string, pathExists: (path: string) => boolean): Candidate[] {
  const found: Candidate[] = []
  for (const row of psOutput.split('\n')) {
    const parsed = PS_ROW_RE.exec(row)
    if (parsed === null) continue
    const [, pid, , pgid, command] = parsed
    if (pid === undefined || pgid === undefined || command === undefined) continue
    const head = command.trim().split(/\s+/).slice(0, 2).join(' ')
    const scratch = SCRATCH_WT_RE.exec(head)?.[1]
    if (scratch === undefined || pathExists(`${scratch}/wt`)) continue
    found.push({ pid: Number(pid), pgid: Number(pgid) })
  }
  return found
}

/** Stops the leftovers of every flux stack whose `done-check` scratch dir is gone. One failed step is warned about and the rest still run. */
export async function sweepDoneCheckFluxStacks(deps: FluxStackSweepDeps): Promise<FluxStackSweepResult> {
  const result: FluxStackSweepResult = { stoppedPids: [], removedContainers: [] }
  try {
    const listed = await deps.run('ps', ['-axww', '-o', 'pid=,ppid=,pgid=,command='])
    for (const { pid, pgid } of orphanedProcesses(listed.stdout, deps.pathExists)) {
      // `flux-ctl up` starts the API and the web server as process-group leaders, so a leader takes its group (its workers) with it.
      deps.terminate(pid, pgid === pid)
      result.stoppedPids.push(pid)
    }
  } catch (error: unknown) {
    deps.warn(`done-check flux sweep: ps failed: ${errorMessage(error)}`)
  }
  let containers: string
  try {
    containers = (await deps.run('docker', ['ps', '-a', '--filter', 'label=flux-ctl.worktree', '--format', '{{.ID}}\t{{.Label "flux-ctl.worktree"}}'])).stdout
  } catch (error: unknown) {
    // A machine with no docker binary has no stack to stop; warning every sweep would only fill the log.
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return result
    deps.warn(`done-check flux sweep: docker ps failed: ${errorMessage(error)}`)
    return result
  }
  for (const row of containers.split('\n')) {
    const [id, label] = row.split('\t')
    if (id === undefined || id === '' || label === undefined) continue
    const dir = label.trim()
    if (!SCRATCH_SEGMENT_RE.test(dir) || deps.pathExists(dir)) continue
    try {
      // -v: a container removed without its volume keeps the database on disk.
      await deps.run('docker', ['rm', '-fv', id])
      result.removedContainers.push(id)
    } catch (error: unknown) {
      deps.warn(`done-check flux sweep: docker rm ${id} (${dir}) failed: ${errorMessage(error)}`)
    }
  }
  return result
}
