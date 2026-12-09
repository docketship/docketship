/**
 * docketship#539: the bridge updater (`launchd/update.ts`) records which commit it is building,
 * restarting onto, or has made live, and `verify-live` reads that record instead of polling a bridge
 * that is mid-restart. The file is advisory: a missing or unreadable file reads as `null`, and a
 * failed write never fails an update.
 *
 * Imports only node: builtins and `json-file.ts`, with `.ts` specifiers, because `launchd/update.ts` runs
 * under Node's type stripping with no build step. `json-file.ts` keeps its own imports loadable the same way.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJson } from '../../state/json-file.ts'

/** #585: how long the updater may keep waiting, from the first `waiting` record after the last build, before it builds whatever the quiet period says. `verify-live` (#619) waits at least this long on a `waiting` record. #1611 set 30 minutes; on 2026-11-11 the owner set 5, because autostart merges all night and a 30-minute wait kept each merge off the page that long. */
export const UPDATER_MAX_WAIT_MS = 5 * 60_000

/** Lives at the root of the live checkout: `dist/` is wiped by the build the updater runs. */
export const UPDATER_STATE_FILE = '.updater-state.json'

/**
 * `waiting`: develop has not held `target` for the quiet period yet; `at` is when the updater first saw it (#575), and `since` is when the first `waiting` record after the last build was written (#585).
 * `unchanged`: `target` differs from the running build only in reqts/, docs/, tests/ or *.md files, so the updater checked it out and rebuilt `dist` without an install or a restart (#575, #1235).
 * `ci-red`: the `gate` check run of `target`'s develop CI failed, so the updater built nothing and the bridge keeps running `live` (`reqts/updater-green-ci.md`). A pending gate leaves the phase `waiting`.
 */
export type UpdaterPhase = 'waiting' | 'building' | 'restarting' | 'live' | 'unchanged' | 'failed' | 'ci-red'

export interface UpdaterState {
  /** What the updater tracks now: the commit `origin/develop` resolved to on its last tick that needed work, or the older passed commit it built while that one's gate was pending (#4784). */
  target: string
  phase: UpdaterPhase
  /** The commit the bridge was last restarted onto (the build it runs), or null before the first build. */
  live: string | null
  /** The build or restart failure for `target` (phase `failed`), the red gate (phase `ci-red`), or the last gate lookup error (phase `waiting`). */
  error?: string
  /** ISO timestamp of the write. */
  at: string
  /** #585: set only when `phase` is `waiting`; carried over when the target changes, so the maximum wait counts from the first merge after the last build. */
  since?: string
}

const PHASES: readonly string[] = ['waiting', 'building', 'restarting', 'live', 'unchanged', 'failed', 'ci-red']

export function readUpdaterState(dir: string): UpdaterState | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(join(dir, UPDATER_STATE_FILE), 'utf8'))
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const { target, phase, live, error, at, since } = parsed as Record<string, unknown>
  if (typeof target !== 'string' || typeof phase !== 'string' || !PHASES.includes(phase)) return null
  if (live !== null && typeof live !== 'string') return null
  return {
    target,
    phase: phase as UpdaterPhase,
    live,
    ...(typeof error === 'string' ? { error } : {}),
    at: typeof at === 'string' ? at : '',
    ...(typeof since === 'string' ? { since } : {}),
  }
}

export function writeUpdaterState(dir: string, state: UpdaterState): void {
  writeJson(join(dir, UPDATER_STATE_FILE), state)
}

/** Beside `.updater-state.json`: the state file only changes when work happens, so an updater that fails before any work (a git timeout) left no trace. Every tick writes this one. */
const UPDATER_TICK_FILE = '.updater-tick.json'

export interface UpdaterTick {
  /** ISO timestamp of the tick's end. */
  at: string
  /** The error that ended the tick; absent when the tick finished (even with a build failure, which `.updater-state.json` records). */
  error?: string
}

export function writeUpdaterTick(dir: string, tick: UpdaterTick): void {
  writeJson(join(dir, UPDATER_TICK_FILE), tick)
}


