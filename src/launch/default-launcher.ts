import { existsSync } from 'node:fs'
import { normalizeProject } from '../config/project-path.js'
import type { StarterDeps } from './start.js'
import type { T3Client, T3Shell } from '../t3/client.js'
import { T3Error } from '../t3/errors.js'
import { openSnapshotStore } from '../producer/runtime/storage.js'
import { createLauncher, LaunchFailure, type LaunchScope, type Launcher } from './launcher.js'
import type { LaunchRecord } from '../core/model.js'
import { createLedger, type Ledger } from './ledger.js'
import type { ListedThread } from './phase.js'

export type ShellThread = T3Shell['threads'][number]
/**
 * PICKER-66 and #285: every runner, Start included, reuses only a live thread (neither settled nor archived).
 * #737: a subagent shares its parent's worktreePath and T3 leaves it unsettled when the parent settles, so it never counts as the story's thread.
 */
export const liveThread = (t: ShellThread): boolean =>
  (t.settledAt ?? null) === null && (t.archivedAt ?? null) === null && t.lineage?.relationshipToParent !== 'subagent'

/** #638: true when a live thread of `project` runs in the worktree at `dir`. */
export const liveThreadBoundTo = (shell: T3Shell, projectId: string, dir: string): boolean =>
  shell.threads.some((t) => t.projectId === projectId && t.worktreePath !== null && normalizeProject(t.worktreePath) === normalizeProject(dir) && liveThread(t))

/**
 * #627: T3's shell, read once per launch. With a `scope` the first call starts the read and every later call, from the admit, the
 * existing-thread lookup or the attempt, awaits the same one; with none every call reads. The listing check after `launchThread` calls
 * `t3.shell()` directly, because it waits for a read newer than the launch.
 */
export function launchShellRead(t3: T3Client, scope: LaunchScope | undefined): Promise<T3Shell> {
  if (scope === undefined) return t3.shell()
  scope.read ??= t3.shell()
  return scope.read
}

/** #311: the T3 threads the launcher's admit reads, keyed by id. */
async function listedThreads(t3: T3Client, scope: LaunchScope | undefined): Promise<Map<string, ListedThread>> {
  const shell = await launchShellRead(t3, scope)
  return new Map(shell.threads.map((t) => [t.id, t]))
}

/**
 * #311: the launcher a bridge shares across its buttons. Its `findExisting` is the pre-ledger rule (PICKER-66, #285): a live
 * T3 thread already on the worktree, which has no launch record yet, answers a click instead of a second launch.
 */
export function createDefaultLauncher(deps: Pick<StarterDeps, 't3' | 'now' | 'newId'> & { ledger: Ledger; recorded?(record: LaunchRecord): void }): Launcher {
  return createLauncher({
    ledger: deps.ledger,
    newId: deps.newId,
    now: deps.now,
    shell: (scope) => listedThreads(deps.t3, scope),
    recorded: deps.recorded,
    findExisting: async (plan, scope) => {
      if (!existsSync(plan.dir)) return undefined
      await deps.t3.assertProtocol()
      const shell = await launchShellRead(deps.t3, scope)
      const project = shell.projects.find((p) => normalizeProject(p.workspaceRoot) === plan.root)
      if (project === undefined) return undefined
      const dir = normalizeProject(plan.dir)
      return shell.threads.find((t) => t.projectId === project.id && t.worktreePath !== null && normalizeProject(t.worktreePath) === dir && liveThread(t))?.id
    },
  })
}

const launchers = new WeakMap<StarterDeps, Launcher>()

export function launcherFor(deps: StarterDeps): Launcher {
  if (deps.launcher !== undefined) return deps.launcher
  let launcher = launchers.get(deps)
  if (launcher === undefined) {
    launcher = createDefaultLauncher({ t3: deps.t3, now: deps.now, newId: deps.newId, ledger: createLedger(openSnapshotStore(':memory:')) })
    launchers.set(deps, launcher)
  }
  return launcher
}

/** A definite failure before any command leaves: the record keeps `no-project`, and the caller sees a T3Error with the same text. */
export const noProject = (message: string): LaunchFailure => new LaunchFailure('no-project', message, { cause: new T3Error(message) })
