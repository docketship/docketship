/**
 * PICKER-93 (#93): a picker story is done when the live bridge runs its merge commit, not at merge.
 * `docketship verify-live <merge sha>` reads the build id the bridge stamps on its page shell
 * (`data-build-id`, `html.ts`) and compares it with the merge commit. The updater
 * (`launchd/update.ts`) ticks every 2 minutes and builds a sha only after develop has held it for
 * a 5-minute quiet period (#575), so the check retries for up to 12 minutes before it fails. It never
 * restarts the bridge itself.
 *
 * #181: another PR can merge before the check runs, so the updater moves the bridge past the merge
 * commit. A live build that has the merge commit as an ancestor (`git merge-base --is-ancestor`) also passes.
 *
 * #281: the ancestry check ran in the caller's cwd only. A thread's clone that never fetched the live
 * build's commit made git exit 128 (unknown commit), read as "not an ancestor", so the check failed
 * after 5 minutes. It now also runs in the checkout that holds the running `cli.js`, which built the live commit.
 *
 * #539: polling the bridge while the updater rebuilt and restarted it hit refused connections and old
 * builds in half the threads that ran this. The updater now records its phase for the target commit
 * (`producer/common/updater-state.ts`). This command reads that record: it prints the phase on each wait
 * line, requests the bridge only once the updater says the sha is live (or when there is no record),
 * and exits 1 at once with the build's error when the updater failed. The last line printed is always a
 * `verdict:` line, so an exit 0 never ends on an earlier error line.
 *
 * #575: the updater records `waiting` during its quiet period, and `unchanged` for a sha whose diff touches
 * only reqts/, docs/, tests/ or *.md. It builds and restarts nothing for `unchanged`, so the bridge never
 * carries that sha's build id; the check exits 0 on the updater's record without requesting the bridge.
 *
 * #619: the updater's maximum wait (#585) lets a `waiting` record last 5 minutes from its `since`, which
 * with a tick and a build is longer than the 12-minute deadline. While the record for the sha is `waiting` and its `since` (its `at` on a
 * record written before #585) is within the maximum wait, the deadline is at least `since` plus the maximum
 * wait plus a tick and a build.
 *
 * #949: a story's `journey: <feature>/<name>` Done-when items run after the build check passes (`verify/features/<feature>.md`,
 * `src/verify/journeys.ts`). The check finds the story the merge sha closes, reads one snapshot of the live page and evaluates each
 * journey on it, read-only. It prints one `journey <ref>: pass|fail` line per item before the `verdict:` line; a failing journey makes
 * the verdict FAIL and the exit 1. The run is local: no Actions job.
 *
 * #2851: `verify-live <sha> --sandbox` skips the build check and reads the page from a sandbox hub started from this install
 * (`sandbox up`, one read, `sandbox down`), so a journey runs without a live hub or bridge. The journeys are the same.
 */

import { dirname, join } from 'node:path'
import { z } from 'zod'
import { fileURLToPath } from 'node:url'
import { nodeGitRunner } from '../../producer/common/git.js'
import { readUpdaterState, UPDATER_MAX_WAIT_MS, type UpdaterState } from '../../producer/common/updater-state.js'
import { hubTargetOf, type HubTargetSource } from '../../config/env-file.js'
import { ports } from '../../ports/index.js'
import { ghPort } from '../../producer/issue-graph/fetch.js'
import { open as openPicker } from '../../sandbox/drive-cli.js'
import { readPage, type DriveSnapshot } from '../../sandbox/drive-snapshot.js'
import { readCheckoutPage } from '../../done-check/done-check.js'
import { journeyRefsForSha, readJourneyMap, runLiveJourneys, type JourneyResult } from '../../verify/journeys.js'

import { errorMessage } from '../../util/errors.js'
import { srcRootUrl } from '../../util/src-root-url.js'

/** Where this module's paths resolve from: its old `src/` root file in source, the bundle chunk once built (`src/util/src-root-url.ts`). */
const SRC_ROOT_URL = srcRootUrl(import.meta.url, 2)
/** The feature map of this picker install: `verify/features/` under the directory that holds `src/` (or `dist/`). */
export const featureMapDir = (): string => join(dirname(fileURLToPath(SRC_ROOT_URL)), '..', 'verify', 'features')

export const VERIFY_LIVE_DEADLINE_MS = 12 * 60_000
/** The 12-minute deadline less the updater's 5-minute quiet period: what a tick and a build take once the updater stops waiting. */
const TICK_AND_BUILD_MS = VERIFY_LIVE_DEADLINE_MS - 5 * 60_000
const RETRY_INTERVAL_MS = 10_000
const FETCH_TIMEOUT_MS = 5_000

const USAGE = 'usage: docketship verify-live <merge sha> [--sandbox]\n'

export type LiveBuildCheck =
  | { ok: true; live: string; expected: string }
  | { ok: false; live: string | null; expected: string; reason: string }

/** Compares a live build id (null when none was found) with `sha`, shortened to the id's length. `missing` is the reason when there is no id. */
function compareBuild(sha: string, live: string | null, missing: (expected: string) => string): LiveBuildCheck {
  const full = sha.trim().toLowerCase()
  if (live === null) {
    const expected = full.slice(0, 7)
    return { ok: false, live, expected, reason: missing(expected) }
  }
  const expected = full.slice(0, Math.max(live.length, 7))
  const id = live.toLowerCase()
  if (id.length >= 7 && (id === expected || id.startsWith(full))) return { ok: true, live, expected }
  return { ok: false, live, expected, reason: `live build ${live} is not the merge commit ${expected}` }
}

/** Compares the page shell's `data-build-id` with `sha`, shortened to the badge's length. */
export function liveBuildMatches(sha: string, html: string): LiveBuildCheck {
  return compareBuild(sha, /\bdata-build-id="([^"]*)"/.exec(html)?.[1] ?? null, (expected) => `the page has no data-build-id (expected ${expected})`)
}

/** docketship#2363: compares the `buildId` of the hub's `GET /api/system` (null when it reports none) with `sha`, shortened to the id's length. */
export function hubBuildMatches(sha: string, buildId: string | null): LiveBuildCheck {
  return compareBuild(sha, buildId, (expected) => `the hub reports no buildId (expected ${expected})`)
}

const HubSystemSchema = z.object({ buildId: z.string().optional() })

/** The build id the hub reports, read with its bearer token. Throws when the hub does not answer 200 or answers another shape. */
async function readHubBuildId(hub: { url: string; token: string }, fetcher: typeof fetch): Promise<string | null> {
  const url = `${hub.url.replace(/\/+$/, '')}/api/system`
  const res = await fetcher(url, { headers: { authorization: `Bearer ${hub.token}` }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  if (!res.ok) throw new Error(`GET ${url} returned ${res.status}`)
  return HubSystemSchema.parse(await res.json()).buildId ?? null
}

export interface VerifyLiveIo {
  /** The hub's page URL: the journeys run against it, and the build check reads it when `hub` is absent (a test's page server). `--sandbox` never reads it. */
  url: string
  /** docketship#2363: the hub (`DOCKETSHIP_HUB_URL` and `DOCKETSHIP_HUB_TOKEN`). When set, the build check reads the hub's `buildId` instead of the page's `data-build-id`. */
  hub?: { url: string; token: string }
  /** Default: the ports' `fetch`. */
  fetch?: typeof fetch
  now(): number
  sleep(ms: number): Promise<void>
  /** True when commit `ancestor` is in the history of commit `descendant`. Rejects or resolves false for an unknown commit. */
  isAncestor(ancestor: string, descendant: string): Promise<boolean>
  /** The updater's record, or null when it has written none. */
  readUpdaterState(): UpdaterState | null
  /** #949: the journey results of the story merge commit `sha` closes, run against the live page, or against `page` when the run is `--sandbox`. Absent: no journeys run. */
  runJourneys?(sha: string, page?: () => Promise<DriveSnapshot>): Promise<JourneyResult[]>
  /** #2851: one read of a sandbox hub's page; the reader starts the sandbox and stops it again. `--sandbox` requires it. */
  sandboxPage?(): Promise<DriveSnapshot>
  out(text: string): void
  err(text: string): void
}

/**
 * `git merge-base --is-ancestor` run in each of `cwds` in turn: true as soon as one exits 0.
 * Any other exit (1: not an ancestor, 128: unknown commit) is false for that checkout, so a clone that
 * lacks `descendant` does not decide the answer while a later checkout has it.
 */
export async function gitIsAncestor(ancestor: string, descendant: string, cwds: string | string[]): Promise<boolean> {
  for (const cwd of typeof cwds === 'string' ? [cwds] : cwds) {
    try {
      await nodeGitRunner().run(['merge-base', '--is-ancestor', ancestor, descendant], cwd)
      return true
    } catch {
      continue
    }
  }
  return false
}

/** What the updater's record says about one sha. */
export type UpdaterStatus =
  | { kind: 'unknown' }
  | { kind: 'queued' | 'waiting' | 'building' | 'restarting' | 'live' | 'unchanged'; target: string; live: string | null }
  | { kind: 'failed' | 'ci-red'; target: string; live: string | null; error: string }

const short = (sha: string | null): string => (sha === null ? 'none' : sha.slice(0, 7))

/**
 * Reads the updater's record for `sha`. `live` when the bridge was last restarted onto `sha` or a
 * descendant; the phase of `target` when `target` is `sha` or a descendant; `queued` when the updater
 * has not reached `sha` (it fetches every 2 minutes).
 */
export async function updaterStatusFor(sha: string, state: UpdaterState | null, isAncestor: VerifyLiveIo['isAncestor']): Promise<UpdaterStatus> {
  if (state === null) return { kind: 'unknown' }
  const full = sha.trim().toLowerCase()
  const covers = async (commit: string | null): Promise<boolean> => {
    if (commit === null) return false
    const id = commit.toLowerCase()
    return id.startsWith(full) || (await isAncestor(full, commit).catch(() => false))
  }
  const { target, live } = state
  if (await covers(live)) return { kind: 'live', target, live }
  if (!(await covers(target))) return { kind: 'queued', target, live }
  if (state.phase === 'failed' || state.phase === 'ci-red') return { kind: state.phase, target, live, error: state.error ?? 'the updater recorded no error text' }
  return { kind: state.phase, target, live }
}

function describeWait(status: UpdaterStatus): string {
  if (status.kind === 'unknown') return 'updater: state unavailable'
  const detail = status.kind === 'queued' ? `the updater targets ${short(status.target)}` : short(status.target)
  return `updater: ${status.kind} ${detail} (live ${short(status.live)})`
}

async function fetchPage(url: string): Promise<string> {
  const res = await ports().env.fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  if (!res.ok) throw new Error(`GET ${url} returned ${res.status}`)
  return res.text()
}

export async function runVerifyLive(argv: string[], io: VerifyLiveIo): Promise<number> {
  const sandbox = argv.includes('--sandbox')
  const [sha, ...rest] = argv.filter((arg) => arg !== '--sandbox')
  if (sha === undefined || rest.length > 0 || !/^[0-9a-f]{7,40}$/i.test(sha)) {
    io.err(`${USAGE}verdict: FAIL, expected one hex merge sha\n`)
    return 2
  }
  const startedAt = io.now()
  /** The build check passed: run the story's journeys, print one line each, then the verdict. A failed journey turns the verdict into FAIL. */
  const finishOk = async (updater: string, verdict: string, page?: () => Promise<DriveSnapshot>): Promise<number> => {
    io.out(`${updater}\n`)
    let results: JourneyResult[]
    try {
      results = (await io.runJourneys?.(sha.trim(), page)) ?? []
    } catch (error) {
      io.err(`verdict: FAIL, the journey: items could not run: ${errorMessage(error)}\n`)
      return 1
    }
    for (const result of results) io.out(`journey ${result.ref}: ${result.ok ? 'pass' : 'fail'}\n`)
    const failed = results.filter((r) => !r.ok)
    if (failed.length > 0) {
      io.err(`verdict: FAIL, ${failed.length} of ${results.length} journeys failed: ${failed.map((r) => `${r.ref} (${r.detail})`).join('; ')}\n`)
      return 1
    }
    io.out(`${verdict}\n`)
    return 0
  }
  if (sandbox) {
    if (io.sandboxPage === undefined) {
      io.err(`${USAGE}verdict: FAIL, this install cannot start a sandbox\n`)
      return 2
    }
    return finishOk('sandbox: the journeys read a sandbox hub over fixture data', 'verdict: ok, the journeys ran over a sandbox hub page; no live build was checked', io.sandboxPage)
  }
  const served = io.hub === undefined ? `bridge at ${io.url}` : `hub at ${io.hub.url}`
  let deadline = startedAt + VERIFY_LIVE_DEADLINE_MS
  for (;;) {
    const record = io.readUpdaterState()
    const status = await updaterStatusFor(sha, record, io.isAncestor)
    if (status.kind === 'waiting' && record !== null) {
      const windowStart = Date.parse(record.since ?? record.at)
      // A start in the future (clock skew) or an unparseable one extends nothing.
      if (windowStart <= io.now()) deadline = Math.max(deadline, windowStart + UPDATER_MAX_WAIT_MS + TICK_AND_BUILD_MS)
    }
    const updater = describeWait(status)
    if (status.kind === 'failed') {
      io.err(`${updater}\nthe updater failed to build ${short(status.target)}:\n${status.error}\nverdict: FAIL, the updater failed to build ${short(status.target)}; the bridge still runs ${short(status.live)}\n`)
      return 1
    }
    if (status.kind === 'ci-red') {
      io.err(`${updater}\nthe updater did not deploy ${short(status.target)}: ${status.error}\nverdict: FAIL, develop CI failed for ${short(status.target)}; the bridge still runs ${short(status.live)}\n`)
      return 1
    }
    let failure: string
    if (status.kind === 'unchanged') {
      return finishOk(updater, `verdict: ok, the merge commit changes only reqts/, docs/, tests/ or *.md files: the updater recorded ${short(status.target)} without a restart, and the bridge runs ${short(status.live)}`)
    }
    if (status.kind === 'queued' || status.kind === 'waiting' || status.kind === 'building' || status.kind === 'restarting') {
      failure = updater
    } else {
      try {
        const check = io.hub === undefined ? liveBuildMatches(sha, await fetchPage(io.url)) : hubBuildMatches(sha, await readHubBuildId(io.hub, io.fetch ?? ((url, init) => ports().env.fetch(url, init))))
        if (check.ok) {
          return finishOk(updater, `verdict: ok, live ${check.live} expected ${check.expected}: the ${served} runs the merge commit`)
        }
        if (check.live !== null && /^[0-9a-f]{7,40}$/i.test(check.live) && (await io.isAncestor(sha.trim(), check.live).catch(() => false))) {
          return finishOk(updater, `verdict: ok, live ${check.live} descends from the merge commit ${check.expected}: the ${served} runs the change`)
        }
        failure = `${updater}; live ${check.live ?? 'none'} expected ${check.expected}: ${check.reason}`
      } catch (error) {
        failure = `${updater}; cannot read ${io.hub?.url ?? io.url}: ${errorMessage(error)}`
      }
    }
    const left = deadline - io.now()
    if (left <= 0) {
      io.err(`${failure}\nverdict: FAIL, gave up after ${Math.round((io.now() - startedAt) / 60_000)} minutes\n`)
      return 1
    }
    io.out(`${failure}; retrying\n`)
    await io.sleep(Math.min(RETRY_INTERVAL_MS, left))
  }
}

/** One read of the live picker page: rows and banners, no click. */
async function readLivePage(url: string): Promise<DriveSnapshot> {
  const session = await openPicker(url)
  try {
    return await session.page.evaluate(readPage)
  } finally {
    await session.close()
  }
}

/** #4115: what `verify-live` prints when no hub is configured; no bridge listens on a default port to fall back to. */
const NO_HUB_MESSAGE = 'no hub configured: set DOCKETSHIP_HUB_URL and DOCKETSHIP_API_TOKEN (environment or ~/.config/docketship/env)'

/**
 * The `verify-live` subcommand of `docketship`: the build check reads the hub (`DOCKETSHIP_HUB_URL`), and the journeys run on the hub's page.
 * With no hub it exits 2, except under `--sandbox`, which reads a sandbox hub of its own. `opts` injects the hub lookup and the output (tests).
 */
export async function verifyLiveMain(argv: string[], opts: { hub?: HubTargetSource; out?(text: string): void; err?(text: string): void } = {}): Promise<number> {
  // Node prints its "SQLite is an experimental feature" warning on a process tick after start-up; let it print before the verdict, which must stay the last line.
  await new Promise<void>((done) => setImmediate(done))
  const out = opts.out ?? ((text: string) => process.stdout.write(text))
  const err = opts.err ?? ((text: string) => process.stderr.write(text))
  const hub = hubTargetOf(opts.hub ?? {}, () => ports().env.all())
  if (hub === null && !argv.includes('--sandbox')) {
    err(`${NO_HUB_MESSAGE}\nverdict: FAIL, ${NO_HUB_MESSAGE}\n`)
    return 2
  }
  const url = hub?.url ?? ''
  return runVerifyLive(argv, {
    url,
    ...(hub === null ? {} : { hub }),
    now: () => ports().clock.now(),
    readUpdaterState: () => readUpdaterState(join(dirname(fileURLToPath(SRC_ROOT_URL)), '..')),
    isAncestor: (ancestor, descendant) => gitIsAncestor(ancestor, descendant, [process.cwd(), fileURLToPath(new URL('.', SRC_ROOT_URL))]),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    // #2851: the sandbox of this built install starts, one read of its page, and it stops again.
    sandboxPage: () => readCheckoutPage(join(dirname(fileURLToPath(SRC_ROOT_URL)), '..'), ports().env.all()),
    runJourneys: async (sha, page) => {
      const refs = journeyRefsForSha(sha, ghPort)
      if (refs.length === 0) return []
      return runLiveJourneys({ map: readJourneyMap(featureMapDir()), refs: async () => refs, snapshot: page ?? (() => readLivePage(url)) })
    },
    out,
    err,
  })
}
