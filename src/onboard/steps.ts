import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname } from 'node:path'
import { z } from 'zod'
import type { AfterPr } from '../core/model.js'
import type { ReviewStandard } from '../core/review-standard.js'
import { expandHome } from '../github-app/setup.js'
import { parseAfterPr, reviewStandardOf } from '../../packages/hub/src/github-read/policy-source.js'
import { readChoices } from './choices.js'
import { NO_RELAY_NOTICE } from './relay-notice.js'
import { createEpicLabel, createStarterEpic, readRepoState, readViewer, repoCandidates } from './github.js'
import type { Detection, EventTier, OnboardContext, RepoApplyResult, RepoEvents, RepoSetupRow, StepGaps, StepId, StepReport } from './types.js'
import { ports } from '../ports/index.js'
import { writeJson } from '../state/json-file.js'

import { errorMessage } from '../util/errors.js'
import { ownerFromGhUser, type Owner } from '../core/owner.js'
// ONBOARD-2 (#3): the six steps of reqts/onboarding-wizard.md. Each `detect` reads the world and keeps no progress, so a run interrupted anywhere resumes at the first step with a gap.

const REQUIRED_SCOPE = 'repo'
const MINT_TOKEN = 't3 auth session issue --token-only'
const VIEW_PREF_KEY = 'picker.view'

const done = (summary: string): Detection<never> => ({ status: 'done', summary })

// ---- registry ----

interface TrackedRepo {
  /** `owner/name`. */
  repo: string
  name: string
  /** Absent in the master registry, which names no checkout path. */
  dir?: string | undefined
  /** docketship#2349: the registry entry's `after_pr`, `checks` when it sets none. */
  afterPr: AfterPr
  /** docketship#2349: the registry entry's `review_standard`, MoSCoW with M and S when it sets none. */
  reviewStandard: ReviewStandard
}

const RegistrySchema = z.array(z.object({ name: z.string(), dir: z.string().optional(), tracker: z.string().optional(), after_pr: z.unknown().optional(), review_standard: z.unknown().optional() }).loose())

function readRegistryEntries(path: string): z.infer<typeof RegistrySchema> {
  if (!existsSync(path)) return []
  return RegistrySchema.parse(JSON.parse(readFileSync(path, 'utf8')))
}

/** Registry entries whose tracker is `github <owner>/<repo>`. */
function trackedRepos(ctx: OnboardContext): TrackedRepo[] {
  return readRegistryEntries(ctx.registryPath).flatMap((entry) => {
    const repo = entry.tracker?.startsWith('github ') ? entry.tracker.slice('github '.length).trim() : ''
    // An entry this step cannot read falls back to the defaults silently; the bridge's policy source warns about it when it reads the same entry.
    return repo === '' ? [] : [{ repo, name: entry.name, dir: entry.dir, afterPr: parseAfterPr(entry.after_pr, () => undefined), reviewStandard: reviewStandardOf(entry.review_standard, () => undefined) }]
  })
}

// ---- 1 Who ----

async function detectWho(ctx: OnboardContext): Promise<Detection<StepGaps['who']>> {
  let viewer
  try {
    viewer = await readViewer(ctx)
  } catch {
    return { status: 'gap', gap: { kind: 'not-signed-in' } }
  }
  // A token that reports no scopes (fine-grained) is taken as sufficient; GitHub answers the first write that it is not.
  if (viewer.scopes !== null && !viewer.scopes.includes(REQUIRED_SCOPE)) return { status: 'gap', gap: { kind: 'missing-scope', scope: REQUIRED_SCOPE } }
  return done(`signed in to GitHub as ${viewer.login}`)
}

// ---- 2 This machine ----

async function t3Answers(ctx: OnboardContext): Promise<boolean> {
  try {
    await ctx.fetch(ctx.t3Url, { signal: AbortSignal.timeout(3000) })
    return true
  } catch {
    return false
  }
}

async function detectMachine(ctx: OnboardContext): Promise<Detection<StepGaps['machine']>> {
  if (!(await t3Answers(ctx))) return { status: 'blocked', reason: `T3 Code did not answer at ${ctx.t3Url}; start T3 Code, or run docketship init --t3-url <url>` }
  if (ctx.token === undefined || ctx.token === '') return { status: 'blocked', reason: `DOCKETSHIP_TOKEN is not set; mint one with: ${MINT_TOKEN}` }
  if (!existsSync(ctx.configPath)) return { status: 'gap', gap: { kind: 'no-config' } }
  return done(`config at ${ctx.configPath}, T3 Code answering at ${ctx.t3Url}`)
}

/** ONBOARD-14 (#223): what `docketship init` asks on a terminal. Each key left out keeps the non-interactive default. */
export interface MachineAnswers {
  checkoutRoots?: string[]
  provider?: { instanceId: string; model: string }
  maxThreads?: number
}

/** docketship#3293: the account `gh api user` names, written to the config as `owner`. Absent when `gh` does not answer; the hub then reads it at boot. */
function ownerFromGh(): Owner | null {
  try {
    return ownerFromGhUser(JSON.parse(ports().github.runSync(['api', 'user']).stdout) as unknown)
  } catch {
    return null
  }
}

/** Writes the machine config and an empty registry beside it; a file already there is left alone. */
export function writeMachineConfig(ctx: OnboardContext, env: NodeJS.ProcessEnv = ports().env.all(), answers: MachineAnswers = {}): void {
  mkdirSync(dirname(ctx.configPath), { recursive: true })
  const relayUrl = env.DOCKETSHIP_RELAY_URL
  const relayClientId = env.DOCKETSHIP_RELAY_CLIENT_ID
  // docketship#3291: a relay is the install's own (both variables name it); with neither, the config has no `relay` key and GitHub is read every 15 minutes.
  const relay = relayUrl !== undefined && relayClientId !== undefined ? { url: relayUrl, clientId: relayClientId } : undefined
  if (!existsSync(ctx.configPath)) {
    const owner = ownerFromGh()
    const config = {
      t3Url: ctx.t3Url,
      ...(owner === null ? {} : { owner }),
      registryPath: ctx.registryPath,
      ...(answers.checkoutRoots === undefined ? {} : { checkoutRoots: answers.checkoutRoots }),
      ...(answers.maxThreads === undefined ? {} : { maxThreads: answers.maxThreads }),
      default: { modelSelection: answers.provider ?? { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'approval-required', interactionMode: 'default' },
      ...(relay === undefined ? {} : { relay }),
    }
    writeJson(ctx.configPath, config)
  }
  if (!existsSync(ctx.registryPath)) writeFileSync(ctx.registryPath, '[]\n')
}

/** docketship#3299, #3305: sets `hub.origin` in the config, the https address a passkey registers against. Every other key stays as it is. */
export function setHubOrigin(ctx: OnboardContext, origin: string): void {
  const config = JSON.parse(readFileSync(ctx.configPath, 'utf8')) as Record<string, unknown>
  const hub = typeof config.hub === 'object' && config.hub !== null ? (config.hub as Record<string, unknown>) : {}
  writeJson(ctx.configPath, { ...config, hub: { ...hub, origin } })
}

// ---- 3 Repos ----

async function detectRepos(ctx: OnboardContext): Promise<Detection<StepGaps['repos']>> {
  const tracked = readRegistryEntries(ctx.registryPath)
  if (tracked.length > 0) return done(`${tracked.length} ${tracked.length === 1 ? 'repo' : 'repos'} tracked`)
  const untracked = new Set(readChoices(ctx.onboardingPath).untracked.map((r) => r.toLowerCase()))
  const candidates = (await repoCandidates(ctx)).filter((c) => !untracked.has(c.repo.toLowerCase()))
  if (candidates.length === 0) return { status: 'blocked', reason: `none of your GitHub repos has a checkout under ${ctx.checkoutRoots.join(', ')}; clone one there or pass docketship init --checkouts <dir>` }
  return { status: 'gap', gap: { candidates } }
}

export class SetupRequestError extends Error {}

/** Adds one registry entry per chosen repo. Until CONFIG-1 (#148) ships, each entry carries the package's default policy keys. */
export async function applyRepos(ctx: OnboardContext, repos: string[]): Promise<{ added: string[] }> {
  const candidates = await repoCandidates(ctx)
  const chosen = repos.map((repo) => {
    const candidate = candidates.find((c) => c.repo.toLowerCase() === repo.toLowerCase())
    if (candidate === undefined) throw new SetupRequestError(`${repo} is not a repo you own with a local checkout`)
    return candidate
  })
  const entries = readRegistryEntries(ctx.registryPath)
  const added: string[] = []
  for (const { repo, dir } of chosen) {
    if (entries.some((entry) => entry.dir === dir)) continue
    entries.push({ name: basename(dir), dir, tracker: `github ${repo}`, risk: 'some', auto_merge: false, repo_tier: 'owned' })
    added.push(repo)
  }
  writeJson(ctx.registryPath, entries)
  return { added }
}

// ---- 4 Repo setup ----

async function rowFor(ctx: OnboardContext, tracked: TrackedRepo): Promise<RepoSetupRow | null> {
  const { repo, afterPr, reviewStandard } = tracked
  try {
    const state = await readRepoState(ctx, repo)
    const row = { repo, needsLabel: !state.label, offerEpic: state.epics === 0, epicChecked: state.openIssues === 0, override: state.override, afterPr, reviewStandard }
    return row.needsLabel || row.offerEpic ? row : null
  } catch (error) {
    return { repo, needsLabel: false, offerEpic: false, epicChecked: false, override: false, afterPr, reviewStandard, error: errorMessage(error) }
  }
}

/** `M and S`, `critical and high`, `M, S and C`. */
const levelsText = (levels: readonly string[]): string => (levels.length < 2 ? levels.join('') : `${levels.slice(0, -1).join(', ')} and ${levels[levels.length - 1]}`)

/** docketship#2349: `octo/alpha: checks`, or `octo/beta: ai-review (moscow, M and S)`: the setting the repo step shows for a repo that needs nothing else. */
function afterPrText({ repo, afterPr, reviewStandard }: TrackedRepo): string {
  return afterPr === 'ai-review' ? `${repo}: ai-review (${reviewStandard.procedure}, ${levelsText(reviewStandard.required)})` : `${repo}: ${afterPr}`
}

async function detectRepoSetup(ctx: OnboardContext): Promise<Detection<StepGaps['repo-setup']>> {
  const tracked = trackedRepos(ctx)
  if (tracked.length === 0) return { status: 'blocked', reason: 'no tracked repo is on GitHub' }
  const rows = (await Promise.all(tracked.map((t) => rowFor(ctx, t)))).filter((row): row is RepoSetupRow => row !== null)
  if (rows.length === 0) return done(`${tracked.length} ${tracked.length === 1 ? 'repo has' : 'repos have'} the epic label and an open epic. After a PR opens: ${tracked.map(afterPrText).join('; ')}`)
  return { status: 'gap', gap: { rows } }
}

export interface RepoSetupApplyRow {
  repo: string
  label: boolean
  epic?: { doneWhen: string }
}

/**
 * Applies the checked plan rows through the API. A failure marks only that repo's result; the other rows still apply.
 * Files would go in one PR per repo, but only for non-default policy, which waits on CONFIG-2 (#37), so no PR is opened here.
 */
export async function applyRepoSetup(ctx: OnboardContext, rows: RepoSetupApplyRow[]): Promise<RepoApplyResult[]> {
  const tracked = new Set(trackedRepos(ctx).map((t) => t.repo))
  for (const row of rows) if (!tracked.has(row.repo)) throw new SetupRequestError(`${row.repo} is not a tracked repo`)
  const results: RepoApplyResult[] = []
  for (const row of rows) {
    const result: RepoApplyResult = { repo: row.repo, ok: true }
    try {
      // docketship#5371: both writes of a repo take one `gh` that carries the repo's App token (`ctx.writeGh`). A null lookup writes nothing and fails this repo.
      const gh = row.label || row.epic !== undefined ? (ctx.writeGh === undefined ? ctx.gh : await ctx.writeGh(row.repo)) : ctx.gh
      if (gh === null) throw new Error(`no App token for ${row.repo}, so nothing was written`)
      const writing = { ...ctx, gh }
      if (row.label) {
        await createEpicLabel(writing, row.repo)
        result.labelCreated = true
      }
      if (row.epic !== undefined) result.epicUrl = await createStarterEpic(writing, row.repo, row.epic.doneWhen)
    } catch (error) {
      result.ok = false
      result.message = errorMessage(error)
    }
    results.push(result)
  }
  return results
}

// ---- 5 Events ----

function relaySignedIn(ctx: OnboardContext): boolean {
  if (ctx.relay === undefined) return false
  try {
    return readFileSync(expandHome(ctx.relay.sessionPath, homedir()), 'utf8').trim() !== ''
  } catch {
    return false
  }
}

/** Where each tracked repo gets its events. The relay session is one per bridge, so every repo shares its tier unless the developer declined the App for it. */
export function repoEvents(ctx: OnboardContext): RepoEvents[] {
  const declined = new Set(readChoices(ctx.onboardingPath).declinedApp.map((r) => r.toLowerCase()))
  const signedIn = relaySignedIn(ctx)
  return trackedRepos(ctx).map(({ repo }): RepoEvents => {
    const tier: EventTier = signedIn && !declined.has(repo.toLowerCase()) ? 1 : 3
    if (tier === 1) return { repo, tier }
    const reason = declined.has(repo.toLowerCase()) ? 'the App install was declined, so this repo polls' : ctx.relay === undefined ? NO_RELAY_NOTICE : 'not signed in to the relay, so this repo polls'
    return { repo, tier, reason }
  })
}

async function detectEvents(ctx: OnboardContext): Promise<Detection<StepGaps['events']>> {
  const repos = repoEvents(ctx)
  if (repos.length === 0) return { status: 'blocked', reason: 'no tracked repo; events wait on step 3' }
  if (ctx.relay === undefined) return { status: 'blocked', reason: NO_RELAY_NOTICE }
  const declined = new Set(readChoices(ctx.onboardingPath).declinedApp.map((r) => r.toLowerCase()))
  const offered = repos.filter((r) => r.tier === 3 && !declined.has(r.repo.toLowerCase()))
  if (offered.length === 0) {
    const polling = repos.filter((r) => r.tier === 3).length
    return done(polling === 0 ? 'every repo gets events through the relay (tier 1)' : `${polling} ${polling === 1 ? 'repo' : 'repos'} on tier 3 polling by choice, the rest on the relay`)
  }
  return { status: 'gap', gap: { repos: offered } }
}

// ---- 6 First view ----

export function applyFirstView(setPref: (key: string, value: string) => void): { view: 'needs-me'; url: string } {
  setPref(VIEW_PREF_KEY, 'needs-me')
  return { view: 'needs-me', url: '/' }
}

// ---- engine ----

interface StepDef {
  id: StepId
  title: string
  runsIn: 'cli' | 'page'
  detect: (ctx: OnboardContext) => Promise<Detection<StepGaps[StepId]>>
}

const STEPS: StepDef[] = [
  { id: 'who', title: 'Who', runsIn: 'cli', detect: detectWho },
  { id: 'machine', title: 'This machine', runsIn: 'cli', detect: detectMachine },
  { id: 'repos', title: 'Repos', runsIn: 'page', detect: detectRepos },
  { id: 'repo-setup', title: 'Repo setup', runsIn: 'page', detect: detectRepoSetup },
  { id: 'events', title: 'Events', runsIn: 'page', detect: detectEvents },
  { id: 'first-view', title: 'First view', runsIn: 'page', detect: (ctx) => detectFirstView(ctx) },
]

/** Steps 1 to 4 must finish before a later step can run; Events may stay on polling without holding up the first view. */
const GATES = new Set<StepId>(['who', 'machine', 'repos', 'repo-setup'])

async function detectFirstView(ctx: OnboardContext): Promise<Detection<StepGaps['first-view']>> {
  if (ctx.readPref?.(VIEW_PREF_KEY) === 'needs-me') return done('the picker opens on Needs me')
  return { status: 'gap', gap: { view: 'needs-me' } }
}

/** Runs every step's detection in order. A step behind a gap or a blocked gate is reported blocked without reading anything. */
export async function detectAll(ctx: OnboardContext): Promise<StepReport[]> {
  const reports: StepReport[] = []
  let waitingOn: string | null = null
  for (const step of STEPS) {
    let detection: Detection<StepGaps[StepId]>
    if (waitingOn !== null) {
      detection = { status: 'blocked', reason: `waits on step ${waitingOn}` }
    } else {
      try {
        detection = await step.detect(ctx)
      } catch (error) {
        detection = { status: 'blocked', reason: errorMessage(error) }
      }
    }
    reports.push({ id: step.id, title: step.title, runsIn: step.runsIn, detection })
    if (waitingOn === null && detection.status !== 'done' && (GATES.has(step.id) || detection.status === 'gap')) waitingOn = step.title
  }
  return reports
}

/** The first step with a gap, or a blocked step among steps 1 to 4, which is where a run resumes; `null` when nothing is left to ask. */
export function resumeAt(reports: StepReport[]): StepId | null {
  return reports.find((report) => report.detection.status === 'gap' || (report.detection.status === 'blocked' && GATES.has(report.id)))?.id ?? null
}

/** docketship#5197: sets `hubOnly` in the config, true on a machine that runs the hub and no agent (`setup --hub-only`). Every other key stays as it is. */
export function setHubOnly(ctx: OnboardContext, hubOnly: boolean): void {
  const config = JSON.parse(readFileSync(ctx.configPath, 'utf8')) as Record<string, unknown>
  writeJson(ctx.configPath, { ...config, hubOnly })
}

/** docketship#5197: true when the config holds `hubOnly: true`; false when it is absent or unreadable. */
export function hubOnlyIn(ctx: OnboardContext): boolean {
  try {
    const config: unknown = JSON.parse(readFileSync(ctx.configPath, 'utf8'))
    return typeof config === 'object' && config !== null && 'hubOnly' in config && config.hubOnly === true
  } catch {
    return false
  }
}
