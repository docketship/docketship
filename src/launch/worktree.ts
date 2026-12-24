import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import type { ThreadFacts } from '../core/model.js'
import { SLOW_GIT_TIMEOUT_MS, nodeGitRunner, retryHalfWrittenWorktree, retryLostRefLock, type GitRunner } from '../producer/common/git.js'

import { errorMessage } from '../util/errors.js'
export { SLOW_GIT_TIMEOUT_MS, nodeGitRunner, type GitRunner }

const FETCH_TIMEOUT_MS = 60_000
const NEVER_INDEX_MARKER = '.metadata_never_index'
/** #517: how long a Start waits on `git fetch origin` before it branches from the refs already fetched. Only a Start's own `fetch origin` refreshes a project's refs: `launchd/update.ts` fetches `origin develop` for the bridge's own checkout alone. */
// #603: 3 s, because `fetch` took 0.4 to 0.5 s of a 0.6 to 0.8 s worktree step in every logged Start, and the picker's goal is a thread within 10 s.
export const FETCH_WAIT_MS = 3_000

/** Last `:`-separated segment of an option id: `repo:EP:EP-1` -> `EP-1`. */
export function idSlug(id: string): string {
  const parts = id.split(':')
  return parts[parts.length - 1] ?? id
}

/** Lowercase kebab of a title: non-alphanumeric runs collapse to one `-`, trimmed, max 40 chars. */
export function titleSlug(title: string): string {
  const collapsed = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  const truncated = collapsed.slice(0, 40).replace(/-+$/, '')
  return truncated === '' ? 'untitled' : truncated
}

export interface WorktreeNames {
  dirName: string
  branch: string
}

/**
 * `ladderId` (PICKER-9's stable ladder id, `S39-1`) when the pusher sends it, else
 * the id's last segment. A PICKER-9 id ends in `<key>-<slug>` (`413-production-recovered`),
 * and conductor's T3 overlay reads the story back from a `story/<ladderId>-...` branch.
 */
export function worktreeNames(option: { id: string; title: string; ladderId?: string }, branchPrefix = 'story'): WorktreeNames {
  // #1942: a `/` in the id (`owner/repo#1000`) nested the directory one level under `.worktrees/`; `#` and other path characters are replaced the same way.
  const id = (option.ladderId ?? idSlug(option.id)).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  const title = titleSlug(option.title)
  return { dirName: `${id.toLowerCase()}-${title}`, branch: `${branchPrefix}/${id}-${title}` }
}

/** The worktree directory `prepareWorktree` computes for an option, without touching git. */
export function worktreeDir(projectRoot: string, option: { id: string; title: string; ladderId?: string }): string {
  const { dirName } = worktreeNames(option)
  return join(projectRoot, '.worktrees', dirName)
}

/**
 * INBOX-8 (#27): names a worktree and branch directly instead of deriving them from an option.
 * `remote` checks out a branch that already lives on origin (fetched, local branch tracking it);
 * `from` is the ref a new branch starts at (an env sha) instead of the configured base.
 */
export interface WorktreeTarget {
  branch: string
  dirName: string
  remote?: boolean
  from?: string
}

/** INBOX-8 (#27): the worktree directory for a named target. */
export function targetDir(projectRoot: string, target: WorktreeTarget): string {
  return join(projectRoot, '.worktrees', target.dirName)
}

export interface WorktreeResult {
  dir: string
  branch: string
  /** This call ran `git worktree add` for this worktree (a prior call, or none, had not already). */
  worktreeCreated: boolean
  /** This call created the branch (as opposed to reusing one that already existed). */
  branchCreated: boolean
}

async function refExists(git: GitRunner, cwd: string, ref: string): Promise<boolean> {
  try {
    await git.run(['show-ref', '--verify', '--quiet', ref], cwd)
    return true
  } catch {
    return false
  }
}

/** Resolves `refs/remotes/origin/HEAD` to the full remote-tracking ref it points at (e.g. `refs/remotes/origin/main`), unstripped so callers pass it to `git worktree add` unambiguously. */
async function resolveOriginHead(git: GitRunner, cwd: string): Promise<string | null> {
  try {
    const { stdout } = await git.run(['symbolic-ref', 'refs/remotes/origin/HEAD'], cwd)
    return stdout.trim()
  } catch {
    return null
  }
}

async function currentBranch(git: GitRunner, cwd: string): Promise<string> {
  const { stdout } = await git.run(['rev-parse', '--abbrev-ref', 'HEAD'], cwd)
  return `refs/heads/${stdout.trim()}`
}

export interface BaseRefProbes {
  /** `refs/remotes/origin/develop` exists. */
  originDevelop: boolean
  /** `refs/heads/develop` exists. */
  localDevelop: boolean
  /** Trimmed `git symbolic-ref refs/remotes/origin/HEAD` output, or null when the command failed. */
  originHead: string | null
}

/**
 * Picks the base ref from probe results, in order: origin/develop, local develop, origin HEAD.
 * Null means no probe matched and the caller falls back to the current branch.
 */
export function chooseBaseRef(probes: BaseRefProbes): string | null {
  if (probes.originDevelop) return 'refs/remotes/origin/develop'
  if (probes.localDevelop) return 'refs/heads/develop'
  return probes.originHead
}

/**
 * Resolves the base branch to branch a new worktree from, as a full ref (`refs/remotes/origin/develop`,
 * `refs/heads/develop`, …). A full ref is unambiguous even when a local branch happens to be named
 * `origin/develop`, which `git` would otherwise refuse to resolve (`fatal: ambiguous object name`).
 * Probes run lazily: a later probe runs only when the earlier ones found nothing.
 */
async function resolveBaseBranch(git: GitRunner, cwd: string, fetch = true): Promise<string> {
  if (fetch) {
    const fetching = git.run(['fetch', 'origin'], cwd, { timeoutMs: FETCH_TIMEOUT_MS }).then(
      () => undefined,
      (error: unknown) => console.warn(`git fetch origin failed, falling back to a local base branch: ${errorMessage(error)}`),
    )
    let timer: ReturnType<typeof setTimeout> | undefined
    const waited = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        console.warn(`git fetch origin still running after ${FETCH_WAIT_MS} ms; branching from the refs already fetched`)
        resolve()
      }, FETCH_WAIT_MS)
    })
    await Promise.race([fetching, waited])
    clearTimeout(timer)
  }
  const originDevelop = await refExists(git, cwd, 'refs/remotes/origin/develop')
  const localDevelop = originDevelop ? false : await refExists(git, cwd, 'refs/heads/develop')
  const originHead = originDevelop || localDevelop ? null : await resolveOriginHead(git, cwd)
  return chooseBaseRef({ originDevelop, localDevelop, originHead }) ?? (await currentBranch(git, cwd))
}

/** The full ref a config-supplied `baseBranch` would resolve to: `origin/<name>` maps to the remote-tracking ref, anything else to a same-named local branch. */
export function configuredCandidateRef(baseBranch: string): string {
  return baseBranch.startsWith('origin/') ? `refs/remotes/${baseBranch}` : `refs/heads/${baseBranch}`
}

/** The candidate full ref when it exists, else `baseBranch` unchanged (so an explicit sha or an already-full ref still works). */
export function configuredBaseRef(baseBranch: string, candidateExists: boolean): string {
  return candidateExists ? configuredCandidateRef(baseBranch) : baseBranch
}

/**
 * Resolves a config-supplied `baseBranch` (a short name, e.g. `develop` or `origin/develop`) to an
 * unambiguous full ref before it reaches `git worktree add`.
 */
async function resolveConfiguredBaseBranch(git: GitRunner, cwd: string, baseBranch: string): Promise<string> {
  return configuredBaseRef(baseBranch, await refExists(git, cwd, configuredCandidateRef(baseBranch)))
}

/** Each `branch` line of `git worktree list --porcelain` output, with the path of the first worktree listed under it. */
function holdersByBranchLine(porcelain: string): ReadonlyMap<string, string> {
  const holders = new Map<string, string>()
  for (const block of porcelain.split(/\n\n+/)) {
    const lines = block.split('\n')
    const worktreeLine = lines.find((l) => l.startsWith('worktree '))
    const branchLine = lines.find((l) => l.startsWith('branch '))
    if (worktreeLine !== undefined && branchLine !== undefined && !holders.has(branchLine)) holders.set(branchLine, worktreeLine.slice('worktree '.length))
  }
  return holders
}

const holderOf = (holders: ReadonlyMap<string, string>, branch: string): string | null => holders.get(`branch refs/heads/${branch}`) ?? null

/** Finds the worktree path already checked out on `branch`, from `git worktree list --porcelain` output. */
export function findWorktreeForBranch(porcelain: string, branch: string): string | null {
  return holderOf(holdersByBranchLine(porcelain), branch)
}

/** The branch (short name) checked out in the worktree registered at `dir`, or null when none is (no worktree there, or a detached one). */
function findBranchAtWorktree(porcelain: string, dir: string): string | null {
  for (const block of porcelain.split(/\n\n+/)) {
    const lines = block.split('\n')
    if (!lines.includes(`worktree ${dir}`)) continue
    const branchLine = lines.find((l) => l.startsWith('branch '))
    return branchLine === undefined ? null : branchLine.slice('branch refs/heads/'.length)
  }
  return null
}

/** True when the worktree registered at `dir` is in `git worktree list --porcelain` output, on a branch or detached. */
function isWorktreeRegisteredAt(porcelain: string, dir: string): boolean {
  return porcelain.split(/\n\n+/).some((block) => block.split('\n').includes(`worktree ${dir}`))
}

/** Where git runs for a worktree at `path`: the thread's project checkout when it still exists, else the nearest existing ancestor of the path (a checkout that moved or was deleted since T3 recorded it). */
export function gitCwdFor(path: string, repoDir?: string | null): string {
  return repoDir != null && existsSync(repoDir) ? repoDir : nearestExistingDir(path)
}

/** reqts/missing-worktree-threads.md: the deepest ancestor of `path` that exists, where git can run to answer for a worktree whose own directory is gone. */
function nearestExistingDir(path: string): string {
  let dir = dirname(path)
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir)
  return dir
}

/** The longest a derive pass waits on one synchronous `git worktree list`; `spawnSync` blocks the bridge's event loop for that long. */
const HOLDER_LOOKUP_TIMEOUT_MS = 5_000

/**
 * `worktreeHolderSync` for a batch of threads: `git worktree list` runs once per directory it is asked from, and a failure counts as no holder.
 * A derive pass asks once per thread whose worktree is gone, so an uncached lookup ran dozens of blocking `git` calls per pass.
 * docketship#4121: the list is parsed once per directory too. Parsing it per thread allocated 238 MB in each full T3 read of an agent with many missing worktrees and a 70 KB list.
 */
export function worktreeHolderLookup(git: GitRunner): (path: string, branch: string, repoDir?: string | null) => string | null {
  const holdersByDir = new Map<string, ReadonlyMap<string, string> | null>()
  return (path, branch, repoDir) => {
    const dir = gitCwdFor(path, repoDir)
    let holders = holdersByDir.get(dir)
    if (holders === undefined) {
      try {
        holders = holdersByBranchLine(git.runSync(['worktree', 'list', '--porcelain'], dir, { timeoutMs: HOLDER_LOOKUP_TIMEOUT_MS }).stdout)
      } catch {
        holders = null
      }
      holdersByDir.set(dir, holders)
    }
    if (holders === null) return null
    const holder = holderOf(holders, branch)
    return holder === path ? null : holder
  }
}

/** Restore found the thread's branch checked out at another path. */
export class BranchCheckedOutError extends Error {
  override name = 'BranchCheckedOutError'

  constructor(
    readonly branch: string,
    readonly checkedOutAt: string,
  ) {
    super(`branch ${branch} is checked out at ${checkedOutAt}`)
  }
}

/** #1242: a missing workspace folder cannot be recreated; `problem` names why, for the row and the refusal. */
export class WorktreeUnrecoverableError extends Error {
  override name = 'WorktreeUnrecoverableError'

  constructor(
    readonly path: string,
    readonly problem: string,
  ) {
    super(problem)
  }
}

/** Runs `git worktree add <path> <branch>` in `repoDir` (the project checkout; default the nearest existing parent of `path`). Throws `WorktreeUnrecoverableError` when the branch no longer exists, `BranchCheckedOutError` when `git worktree list` shows the branch at another path. */
export async function restoreWorktree(git: GitRunner, path: string, branch: string, repoDir?: string | null): Promise<{ path: string }> {
  // A T3 worktree sits outside its repo, so git runs in the project checkout when the thread names one; the nearest existing parent of the path is the fallback.
  const cwd = gitCwdFor(path, repoDir)
  // No repository at all (the checkout moved and the path's parent is no repo): name it, so the refusal is a 409 with a reason and not a git spawn failure.
  try {
    await git.run(['rev-parse', '--git-dir'], cwd)
  } catch {
    throw new WorktreeUnrecoverableError(path, `the workspace folder ${path} is gone and no git checkout was found at ${cwd} to recreate it from`)
  }
  if (!(await refExists(git, cwd, `refs/heads/${branch}`))) {
    throw new WorktreeUnrecoverableError(path, `the workspace folder ${path} is gone and branch ${branch} no longer exists`)
  }
  const porcelain = (await git.run(['worktree', 'list', '--porcelain'], cwd)).stdout
  const holder = findWorktreeForBranch(porcelain, branch)
  if (holder !== null && holder !== path) throw new BranchCheckedOutError(branch, holder)
  // A worktree git still registers at `path` (its directory deleted by hand) needs --force to be added again.
  const args = holder === path ? ['worktree', 'add', '--force', path, branch] : ['worktree', 'add', path, branch]
  await retryHalfWrittenWorktree(`restoring ${path}`, () => git.run(args, cwd, { timeoutMs: SLOW_GIT_TIMEOUT_MS }))
  return { path }
}

/**
 * #1242: before a follow-up resumes a thread, recreates its missing workspace folder from the thread's branch.
 * `intact` when the folder is there, or the thread runs on a remote environment whose disk this is not.
 * Throws `WorktreeUnrecoverableError` when no folder and no branch are left, and `BranchCheckedOutError` when the branch sits elsewhere.
 */
export async function recoverThreadWorktree(
  git: GitRunner,
  thread: Pick<ThreadFacts, 'branch' | 'missingWorktree' | 'environmentId'>,
): Promise<'intact' | 'restored'> {
  const gone = thread.missingWorktree
  if (gone == null || thread.environmentId !== undefined) return 'intact'
  if (thread.branch === null || thread.branch === '') {
    throw new WorktreeUnrecoverableError(gone.path, `the thread's workspace folder ${gone.path} is gone and the thread names no branch to recreate it`)
  }
  await restoreWorktree(git, gone.path, thread.branch, gone.repoDir)
  return 'restored'
}

/** #638: a worktree directory a launch would reuse that holds work or a live thread; the bridge answers 409 naming `dir`. */
export class WorktreeBusyError extends Error {
  override name = 'WorktreeBusyError'

  constructor(
    readonly dir: string,
    why: string,
  ) {
    super(`${dir} ${why}`)
  }
}

/** #638: what a launch knows about a worktree directory beyond git. */
export interface PrepareProbes {
  /** True when a live T3 thread is bound to the worktree at `dir`. */
  liveThreadAt?(dir: string): boolean
  /** #1928: where a leftover directory at the worktree path goes. Absent: the directory stays and `worktree add` fails as before. */
  quarantine?: { stateDir: string; now(): string }
  /** #361: the host platform. `darwin` makes a launch drop `.metadata_never_index` into `<projectRoot>/.worktrees/`, so Spotlight skips every linked worktree. Absent: no marker. */
  platform?: NodeJS.Platform
}

/** #361: Spotlight indexes every linked worktree and feeds `fseventsd` path churn; this empty file in the worktrees directory stops it. Best-effort: a failure warns and the launch goes on. Synchronous, so the launch's own timers (the 3 s fetch wait) do not wait on a disk write. */
function markNeverIndex(worktreesDir: string): void {
  try {
    mkdirSync(worktreesDir, { recursive: true })
    appendFileSync(join(worktreesDir, NEVER_INDEX_MARKER), '')
  } catch (error) {
    console.warn(`could not write ${NEVER_INDEX_MARKER} in ${worktreesDir}: ${errorMessage(error)}`)
  }
}

/** #1928: true when `git worktree list --porcelain` names a worktree below `dir`, such as a nested `owner/repo#1000-…`. */
const holdsRegisteredWorktree = (listing: string, dir: string): boolean =>
  listing.split('\n').some((line) => line.startsWith('worktree ') && line.slice('worktree '.length).startsWith(`${dir}/`))

/** #1928, docketship#1932: true when `dir` exists and git does not register it: no `.git` entry, no worktree registered at it, and none registered below it. */
export const holdsUnregisteredDir = (dir: string, listing: string): boolean =>
  existsSync(dir) && !existsSync(join(dir, '.git')) && !isWorktreeRegisteredAt(listing, dir) && !holdsRegisteredWorktree(listing, dir)

/** #1928: moves a directory git does not register, that holds no `.git` entry and no registered worktree below it, to `<stateDir>/worktree-quarantine/<name>-<UTC stamp>`. Never copies or deletes. */
async function quarantineLeftoverDir(dir: string, listing: string, quarantine: NonNullable<PrepareProbes['quarantine']>): Promise<void> {
  if (!holdsUnregisteredDir(dir, listing)) return
  const stamp = quarantine.now().replace(/[-:]/g, '').replace(/\.\d+/, '')
  const root = join(quarantine.stateDir, 'worktree-quarantine')
  const moved = join(root, `${basename(dir)}-${stamp}`)
  try {
    await mkdir(root, { recursive: true })
    await rename(dir, moved)
  } catch (error) {
    throw new Error(`could not quarantine ${dir} to ${moved}: ${errorMessage(error)}`)
  }
  console.warn(`worktree path ${dir} held a directory git does not register; moved it to ${moved}`)
}

/**
 * Prepares an isolated git worktree/branch for a work option so its T3 thread
 * never runs in the project's main checkout. Reuses an existing worktree or
 * branch for the option's slug when one already exists.
 * docketship#4406: a run that dies on another add's half-written `commondir` runs again. A `-b` add has made its branch before it dies, so the rerun reuses that branch and still reports it created.
 */
export async function prepareWorktree(
  git: GitRunner,
  projectRoot: string,
  option: { id: string; title: string },
  baseBranch?: string,
  branchPrefix = 'story',
  target?: WorktreeTarget,
  probes: PrepareProbes = {},
): Promise<WorktreeResult> {
  const attempt = { madeBranch: false }
  const result = await retryHalfWrittenWorktree(`preparing the worktree for ${option.id}`, () => prepareWorktreeOnce(git, projectRoot, option, baseBranch, branchPrefix, target, probes, attempt))
  return attempt.madeBranch && result.worktreeCreated ? { ...result, branchCreated: true } : result
}

async function prepareWorktreeOnce(
  git: GitRunner,
  projectRoot: string,
  option: { id: string; title: string },
  baseBranch: string | undefined,
  branchPrefix: string,
  target: WorktreeTarget | undefined,
  probes: PrepareProbes,
  attempt: { madeBranch: boolean },
): Promise<WorktreeResult> {
  const branch = target?.branch ?? worktreeNames(option, branchPrefix).branch
  const dir = target === undefined ? worktreeDir(projectRoot, option) : targetDir(projectRoot, target)

  // A worktree directory deleted outside git stays registered (and its branch stays checked out) until pruned, which blocks `worktree add` below.
  await git.run(['worktree', 'prune'], projectRoot)
  const list = await git.run(['worktree', 'list', '--porcelain'], projectRoot)
  const existing = findWorktreeForBranch(list.stdout, branch)
  if (existing !== null) {
    // docketship#3781: a Fix on a PR's head branch lands in the worktree that has the branch checked out, which the authoring thread may still be editing.
    if (target?.remote === true && probes.liveThreadAt?.(existing) === true && (await git.run(['status', '--porcelain'], existing)).stdout.trim() !== '') {
      throw new WorktreeBusyError(existing, 'is bound to a live thread with uncommitted changes')
    }
    return { dir: existing, branch, worktreeCreated: false, branchCreated: false }
  }
  // The dir ignores the prefix, so an Answer or Review lands on the worktree a Start already made there (issue #113).
  const atDir = findBranchAtWorktree(list.stdout, dir)
  if (atDir !== null) {
    return { dir, branch: atDir, worktreeCreated: false, branchCreated: false }
  }
  // #638: a worktree a settled thread left detached. Reuse it when clean and unbound; a dirty or live one is not ours to reset.
  if (isWorktreeRegisteredAt(list.stdout, dir) && target?.remote !== true && target?.from === undefined) {
    if (probes.liveThreadAt?.(dir) === true) throw new WorktreeBusyError(dir, 'is bound to a live thread')
    const dirty = (await git.run(['status', '--porcelain'], dir)).stdout.trim()
    if (dirty !== '') throw new WorktreeBusyError(dir, 'has uncommitted changes')
    const base = baseBranch !== undefined ? await resolveConfiguredBaseBranch(git, projectRoot, baseBranch) : await resolveBaseBranch(git, projectRoot)
    await git.run(['checkout', '-B', branch, base], dir, { timeoutMs: SLOW_GIT_TIMEOUT_MS })
    return { dir, branch, worktreeCreated: false, branchCreated: false }
  }

  if (probes.quarantine !== undefined) await quarantineLeftoverDir(dir, list.stdout, probes.quarantine)
  if (probes.platform === 'darwin') markNeverIndex(join(projectRoot, '.worktrees'))

  // INBOX-8 (#27): a PR's own head branch: fetch it from origin, then check out a local branch tracking it.
  const remoteRef = `refs/remotes/origin/${branch}`
  if (target?.remote === true) {
    await retryLostRefLock(`the fetch of origin/${branch}`, () => git.run(['fetch', 'origin', `+refs/heads/${branch}:${remoteRef}`], projectRoot, { timeoutMs: FETCH_TIMEOUT_MS }))
  }

  if (await refExists(git, projectRoot, `refs/heads/${branch}`)) {
    if (target?.remote === true) {
      // INBOX-8 (#27): a stale local tip would hide the PR's newer commits, so the branch moves up to origin's.
      // docketship#2744: a branch that is no ancestor of origin's was force-pushed by another actor (a rebase thread, a person). No worktree holds it here (a held branch returned above), so the old tip is kept under `refs/docketship/stale/` and the branch moves.
      const behind = await git.run(['merge-base', '--is-ancestor', branch, remoteRef], projectRoot).then(() => true, () => false)
      if (!behind) {
        const oldTip = (await git.run(['rev-parse', `refs/heads/${branch}`], projectRoot)).stdout.trim()
        await git.run(['update-ref', `refs/docketship/stale/${branch}`, oldTip], projectRoot)
        console.warn(`local ${branch} had diverged from origin/${branch}; its old tip ${oldTip} is kept at refs/docketship/stale/${branch} and the branch now follows origin`)
      }
      await git.run(['branch', '-f', branch, remoteRef], projectRoot)
    }
    await git.run(['worktree', 'add', dir, branch], projectRoot, { timeoutMs: SLOW_GIT_TIMEOUT_MS })
    return { dir, branch, worktreeCreated: true, branchCreated: false }
  }

  if (target?.remote === true) {
    attempt.madeBranch = true
    await git.run(['worktree', 'add', '--track', '-b', branch, dir, remoteRef], projectRoot, { timeoutMs: SLOW_GIT_TIMEOUT_MS })
    return { dir, branch, worktreeCreated: true, branchCreated: true }
  }

  if (target?.from !== undefined) {
    // INBOX-8 (#27): the env sha may not be local yet; a failed fetch leaves it to `worktree add` to say so.
    await git.run(['fetch', 'origin'], projectRoot, { timeoutMs: FETCH_TIMEOUT_MS }).catch((error: unknown) => {
      console.warn(`git fetch origin failed before branching from ${target.from}: ${errorMessage(error)}`)
    })
    attempt.madeBranch = true
    await git.run(['worktree', 'add', '-b', branch, dir, target.from], projectRoot, { timeoutMs: SLOW_GIT_TIMEOUT_MS })
    return { dir, branch, worktreeCreated: true, branchCreated: true }
  }

  const base =
    baseBranch !== undefined ? await resolveConfiguredBaseBranch(git, projectRoot, baseBranch) : await resolveBaseBranch(git, projectRoot)
  attempt.madeBranch = true
  await git.run(['worktree', 'add', '-b', branch, dir, base], projectRoot, { timeoutMs: SLOW_GIT_TIMEOUT_MS })
  return { dir, branch, worktreeCreated: true, branchCreated: true }
}

/** BRIEF-8 (#110): the file in a worktree's git dir that tells claude-conductor's hooks docketship started the thread there. */
const THREAD_MARKER = 'docketship-thread'

export interface ThreadMarker {
  id: string
  action: string
  writtenAt: string
}

/**
 * BRIEF-8 (#110): writes `marker` as one JSON line to `<git dir>/docketship-thread` for the worktree at `dir`.
 * The git dir sits outside the working tree, so the file never shows in `git status`, and `git worktree remove` deletes it.
 * Best-effort: a failure warns naming the worktree, and the thread still starts (conductor's gates then apply to it).
 */
export async function writeThreadMarker(git: GitRunner, dir: string, marker: ThreadMarker): Promise<void> {
  try {
    const gitDir = (await git.run(['rev-parse', '--absolute-git-dir'], dir)).stdout.trim()
    // A relative or empty answer would resolve against the bridge's own cwd and stamp the wrong checkout.
    if (!isAbsolute(gitDir)) throw new Error(`git rev-parse --absolute-git-dir printed ${JSON.stringify(gitDir)}`)
    await writeFile(join(gitDir, THREAD_MARKER), `${JSON.stringify(marker)}\n`)
  } catch (error) {
    console.warn(`docketship-thread marker not written for ${dir}: ${errorMessage(error)}`)
  }
}

/** Best-effort cleanup of a worktree/branch this call created, after a later step fails. */
export async function removeWorktree(git: GitRunner, projectRoot: string, result: WorktreeResult): Promise<void> {
  if (!result.worktreeCreated) return
  await git.run(['worktree', 'remove', '--force', result.dir], projectRoot, { timeoutMs: SLOW_GIT_TIMEOUT_MS }).catch((error: unknown) => {
    console.warn(`git worktree remove --force ${result.dir} failed: ${errorMessage(error)}`)
  })
  if (result.branchCreated) {
    await git.run(['branch', '-D', result.branch], projectRoot).catch((error: unknown) => {
      console.warn(`git branch -D ${result.branch} failed: ${errorMessage(error)}`)
    })
  }
}

