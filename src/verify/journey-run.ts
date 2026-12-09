// docketship#953, #4012 (reqts/swarm.md): the journey host behind the agent's `journey-run` command. One request checks out one sha in a scratch
// worktree of the agent's docketship checkout, builds it, reads the sandbox page once and runs one journey on that page. The build and the page
// read are the ones `done-check` uses for a `journey:` item (#1084).
import { existsSync } from 'node:fs'
import path from 'node:path'
import { buildCheckout, checkoutEnv, nvmNodeBinDir, readCheckoutPage, runningNodeBinDir, worktreeCheckoutAt } from '../done-check/done-check.js'
import { ports } from '../ports/index.js'
import type { DriveSnapshot } from '../sandbox/drive-snapshot.js'
import { evaluateJourney, readJourneyMap } from './journeys.js'
import type { JourneyRunOutcome } from './swarm.js'

export interface JourneyHostIo {
  /** A scratch worktree of a commit the remote holds. */
  checkoutAt(sha: string): Promise<{ dir: string; cleanup(): Promise<void> }>
  nodeBinDir(major: string): string | null
  /** docketship#4158: the running Node's bin dir when its major is `major`; the fallback for a machine without `~/.nvm`. */
  runningNodeBinDir?(major: string): string | null
  pathExists(p: string): boolean
  /** Installs and builds `dir`; rejects with the failing step. */
  build(dir: string, env: NodeJS.ProcessEnv): Promise<void>
  /** Starts `dir`'s sandbox, reads its page once and stops it. */
  page(dir: string, env: NodeJS.ProcessEnv): Promise<DriveSnapshot>
  now(): number
}

interface BuiltCheckout {
  env: NodeJS.ProcessEnv
  buildMs: number
  cleanup(): void
}

interface ShaEntry {
  checkout: Promise<{ dir: string; cleanup(): Promise<void> }>
  /** The build of this sha, started by the first run that needs one and shared by every later run (docketship#1663). */
  built: Promise<BuiltCheckout> | null
  /** Runs holding the entry; an entry with none is idle and can be removed. */
  users: number
}

interface JourneyHost {
  /** `unknown-ref` when the feature map at `sha` has no journey `ref` (nothing is built); otherwise the run. Rejects when the checkout, build or page read fails. */
  run(request: { ref: string; sha: string }): Promise<JourneyRunOutcome>
  /** Removes every checkout the host still holds. */
  close(): Promise<void>
}

/**
 * docketship#1663: one scratch checkout and one build per sha, shared by every run of that sha, so a swarm of N runs installs and builds once.
 * Each run still reads the sandbox page itself. A run that reused a build reports `buildMs` 0. The cache is in memory only: it dies with the agent.
 * A request for a new sha removes the idle entries of other shas; an entry held by a run stays until that run ends.
 */
export function createJourneyHost(io: JourneyHostIo): JourneyHost {
  const entries = new Map<string, ShaEntry>()

  const dispose = async (entry: ShaEntry): Promise<void> => {
    const built = await entry.built?.catch(() => null)
    built?.cleanup()
    const checkout = await entry.checkout.catch(() => null)
    await checkout?.cleanup()
  }

  const acquire = (sha: string): ShaEntry => {
    const held = entries.get(sha)
    if (held !== undefined) {
      held.users += 1
      return held
    }
    for (const [other, entry] of entries) {
      if (entry.users === 0) {
        entries.delete(other)
        void dispose(entry)
      }
    }
    const entry: ShaEntry = { checkout: io.checkoutAt(sha), built: null, users: 1 }
    entries.set(sha, entry)
    entry.checkout.catch(() => {
      if (entries.get(sha) === entry) entries.delete(sha)
    })
    return entry
  }

  const build = (dir: string): Promise<BuiltCheckout> => {
    const node = checkoutEnv(dir, io)
    return (async () => {
      try {
        if (node.nodeMissing !== null) throw new Error(node.nodeMissing)
        const buildStart = io.now()
        await io.build(dir, node.env)
        return { env: node.env, buildMs: io.now() - buildStart, cleanup: node.cleanup }
      } catch (error) {
        node.cleanup()
        throw error
      }
    })()
  }

  return {
    async run(request) {
      const entry = acquire(request.sha)
      try {
        const checkout = await entry.checkout
        const journey = readJourneyMap(path.join(checkout.dir, 'verify', 'features')).get(request.ref)
        if (journey === undefined) return { kind: 'unknown-ref', detail: `the feature map at ${request.sha.slice(0, 8)} has no journey ${request.ref}` }
        const starter = entry.built === null
        const built = (entry.built ??= build(checkout.dir))
        let ready: BuiltCheckout
        try {
          ready = await built
        } catch (error) {
          if (entry.built === built) entry.built = null
          throw error
        }
        const journeyStart = io.now()
        const snapshot = await io.page(checkout.dir, ready.env)
        const verdict = evaluateJourney(journey, snapshot)
        return { kind: 'result', ref: request.ref, sha: request.sha, ok: verdict.ok, detail: verdict.detail, ms: io.now() - journeyStart, buildMs: starter ? ready.buildMs : 0 }
      } finally {
        entry.users -= 1
      }
    },
    async close() {
      const held = [...entries.values()]
      entries.clear()
      await Promise.all(held.map(dispose))
    },
  }
}

/** docketship#953, #4012: the most journey runs the agent holds at once; each builds a checkout, so the default stays small. */
export const DEFAULT_MAX_JOURNEY_RUNS = 2

/** docketship#953: at most `limit` calls of `task` run at once; the rest wait their turn in arrival order. */
export function createJourneyGate(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  let running = 0
  const waiting: Array<() => void> = []
  return async (task) => {
    if (running >= limit) await new Promise<void>((resolve) => waiting.push(resolve))
    else running += 1
    try {
      return await task()
    } finally {
      const next = waiting.shift()
      if (next === undefined) running -= 1
      else next()
    }
  }
}

/** The real checkout, build and sandbox, with scratch worktrees added to the git checkout in `repoDir`. */
export function realJourneyHostIo(repoDir: string): JourneyHostIo {
  return {
    checkoutAt: worktreeCheckoutAt(repoDir),
    nodeBinDir: (major) => nvmNodeBinDir(major),
    runningNodeBinDir: (major) => runningNodeBinDir(major),
    pathExists: existsSync,
    build: buildCheckout,
    page: readCheckoutPage,
    now: () => ports().clock.now(),
  }
}
