// The parts of a hub `launch` that prepare a worktree on this machine, shared by the T3 commands (`commands.ts`) and the harness commands (`harness-commands.ts`): the repo's checkout (registry or
// clone), the worktree and branch, and the thread marker. What differs between the two (T3's project registration, a live-thread check against T3's shell) stays with the caller.
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { HubToAgentMessage, ReplyResultSchema } from '@docketship/contracts'
import type { z } from 'zod'
import { checkoutDirName } from '../../../src/config/local-config.js'
import { normalizeProject } from '../../../src/config/project-path.js'
import { SLOW_GIT_TIMEOUT_MS } from '../../../src/producer/common/git.js'
import { prepareWorktree, removeWorktree, WorktreeBusyError, writeThreadMarker } from '../../../src/launch/worktree.js'
import { CommandError } from './command-error.js'
import type { LaunchWorktrees } from './commands.js'

type Launch = Extract<HubToAgentMessage, { kind: 'launch' }>
type LaunchPrepare = NonNullable<Extract<Launch['worktree'], { strategy: 'new' }>['prepare']>

/**
 * A directory as one string for comparison: symlinks resolved when the path exists, `.`/`..` and trailing slashes removed, and lower case on the platforms whose volumes ignore case.
 * T3 stores the path it was given, so its `workspaceRoot` can name the same directory by a symlink, a trailing slash or another case.
 */
export const canonicalDir = (dir: string): string => {
  let real = dir
  try {
    real = realpathSync.native(dir)
  } catch {
    // A path that does not exist (a project T3 holds for a deleted checkout) compares by its normalised spelling.
  }
  const normal = normalizeProject(real).replace(/\/+$/, '')
  return process.platform === 'darwin' || process.platform === 'win32' ? normal.toLowerCase() : normal
}
export const sameDir = (a: string, b: string): boolean => canonicalDir(a) === canonicalDir(b)

/** One find-or-create at a time per checkout, in this process. */
const projectLocks = new Map<string, Promise<unknown>>()
export const withProjectLock = async <T>(key: string, work: () => Promise<T>): Promise<T> => {
  const run = (projectLocks.get(key) ?? Promise.resolve()).then(work, work)
  const tail = run.catch(() => undefined)
  projectLocks.set(key, tail)
  try {
    return await run
  } finally {
    if (projectLocks.get(key) === tail) projectLocks.delete(key)
  }
}

export type LaunchReport = NonNullable<z.infer<typeof ReplyResultSchema>['launch']>

/** The launch record the agent reports for a launch it ran: the record exists once the session started, so it is on step `thread` with one attempt. */
export const launchRecord = (requestId: string, named: { subjectKey: string; kind: string }, threadId: string, branch: string | null, at: string): LaunchReport => ({
  threadId, subjectKey: named.subjectKey, kind: named.kind, commandId: requestId, branch, createdAt: at, attemptedAt: at, sentAt: at, attempts: 1, step: 'thread', errorCode: null, errorText: null,
})

export interface LaunchPrep {
  /**
   * docketship#2231: the checkout of the repo, from the registry or, docketship#2292, a clone made once under `clonesDir`. A failed clone is removed and fails with `invalid`, naming the repo.
   * Resolves to the normalised checkout path.
   */
  checkoutRoot(repo: string): Promise<string>
  /**
   * The worktree and branch the launch asks for under `root`. `liveThreadAt` says whether a live thread holds a worktree path (a `conflict` when it does). The thread marker is written here, after the
   * caller's own steps that can still fail have run: call `mark` last.
   */
  place(command: Launch, prepare: LaunchPrepare, root: string, liveThreadAt: (dir: string) => boolean): Promise<Awaited<ReturnType<typeof prepareWorktree>>>
  /** Writes the thread marker into the prepared worktree. */
  mark(worktreeDir: string, prepare: LaunchPrepare): Promise<void>
  /** Removes a worktree `place` made, after a caller step failed. */
  discard(root: string, worktree: Awaited<ReturnType<typeof prepareWorktree>>): Promise<void>
}

export function createLaunchPrep(w: LaunchWorktrees | undefined, newId: () => string): LaunchPrep {
  const worktrees = (): LaunchWorktrees => {
    if (w === undefined) throw new CommandError('invalid', 'this agent prepares no worktrees (no registry on this machine)')
    return w
  }
  const cloneFor = async (repo: string): Promise<string | undefined> => {
    const wt = worktrees()
    if (wt.clonesDir === undefined) return undefined
    const [owner = '', name = ''] = repo.split('/')
    const dir = join(wt.clonesDir, `${checkoutDirName(owner)}__${checkoutDirName(name)}`)
    const url = wt.cloneUrl?.(repo) ?? `https://github.com/${repo}.git`
    return withProjectLock(`clone:${dir}`, async () => {
      // A directory is reused only when it is a repository whose origin is the one this repo clones from; a half-written or foreign directory is replaced.
      if (existsSync(join(dir, '.git')) && (await wt.git.run(['remote', 'get-url', 'origin'], dir).then((r) => r.stdout.trim() === url, () => false))) return dir
      // The clone goes into a temporary sibling and is renamed into place, so a crash leaves no directory a later launch could mistake for a clone.
      const temp = `${dir}.clone-${newId()}`
      try {
        mkdirSync(dirname(dir), { recursive: true })
        await wt.git.run(['clone', '--quiet', url, temp], dirname(dir), { timeoutMs: SLOW_GIT_TIMEOUT_MS })
        rmSync(dir, { recursive: true, force: true })
        renameSync(temp, dir)
      } catch (error) {
        rmSync(temp, { recursive: true, force: true })
        throw new CommandError('invalid', `the registry on this machine has no checkout for ${repo}, and cloning it failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      return dir
    })
  }
  return {
    async checkoutRoot(repo) {
      const wt = worktrees()
      const listed = wt.checkoutFor(repo)
      // The registry is shared by every machine, so it can name a folder this one never cloned. Git run in a missing folder fails as `spawn git ENOENT`, which names neither the repo nor the folder.
      const missing = listed !== undefined && !existsSync(listed)
      const raw = listed !== undefined && !missing ? listed : await cloneFor(repo)
      if (raw === undefined) throw new CommandError('invalid', `the registry on this machine has no checkout for ${repo}${missing ? `: ${listed} does not exist` : ''}`)
      return normalizeProject(raw)
    },
    async place(command, prepare, root, liveThreadAt) {
      const wt = worktrees()
      return prepareWorktree(
        wt.git,
        root,
        { id: prepare.id, title: prepare.title, ...(prepare.ladderId === undefined ? {} : { ladderId: prepare.ladderId }) },
        command.worktree.strategy === 'new' ? command.worktree.baseBranch : undefined,
        prepare.branchPrefix,
        prepare.target === undefined ? undefined : { branch: prepare.target.branch, dirName: prepare.target.dirName, ...(prepare.target.remote === undefined ? {} : { remote: prepare.target.remote }), ...(prepare.target.from === undefined ? {} : { from: prepare.target.from }) },
        {
          liveThreadAt,
          quarantine: { stateDir: wt.stateDir, now: wt.now },
          platform: process.platform,
        },
      ).catch((error: unknown) => {
        if (error instanceof WorktreeBusyError) throw new CommandError('conflict', error.message)
        throw error
      })
    },
    async mark(worktreeDir, prepare) {
      const wt = worktrees()
      await writeThreadMarker(wt.git, worktreeDir, { id: prepare.id, action: prepare.branchPrefix === 'story' ? 'start' : prepare.branchPrefix, writtenAt: wt.now() })
    },
    async discard(root, worktree) {
      await removeWorktree(worktrees().git, root, worktree)
    },
  }
}
