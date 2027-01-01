// #2061: the live wiring behind `docketship hub serve` (config, the state store, relay, App broker, registry, policy). cli-main.ts loads this file with a dynamic import
// inside the `hub serve` path only, so sandbox, get, call, gh, and gh-token never load these modules.
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import { openHubStore } from '../../../src/adapters/hub-store.js'
import { createCommandAnswerer } from '../../../src/adapters/answer-model.ts'
import { createCardReasonCall } from '../../../src/adapters/card-reason-model.ts'
import type { CardExtractRequest } from '../../../src/core/card-extract.ts'
import { ownRepoOutboundGuard } from '../../../src/adapters/leak-denylist-live.ts'
import { curatorHealthLine, curatorOptionsOf } from './curator-live.ts'
import { DEFAULT_CONFIG_DIR, loadConfig } from '../../../src/config/config.js'
import { readEnv, withEnvFile } from '../../../src/config/env-file.js'
import { startGithubAppBroker } from '../../../src/github-app/setup.js'
import { layoutFor } from '../../../src/config/local-config.js'
import { bootOwner } from '../../../src/config/owner-boot.js'
import { setStepMachine } from '../../../src/core/step-machine.js'
import { ports, type GitHubPort } from '../../../src/ports/index.js'
import { LOCAL_ENVIRONMENT_ID, LOCAL_ENVIRONMENT_LABEL } from '../../../src/t3/environments.js'
import { parseGithubRepo } from '../../../src/producer/picker/tracker.js'
import { addRegistryRepos } from '../../../src/config/registry-add.js'
import { readRegistry, type RegistryProject } from '../../../src/config/registry.js'
import { environmentInstanceMap } from './machine-instance.js'
import { readDevelopEpicPrefixes } from '../../../src/producer/issue-graph/develop-epic-prefixes.js'
import type { RefFileReader } from '../../../src/producer/picker/git-refs.js'
import { createRoleGate, createViewerReader, type ViewerAccess } from '../../../src/policy/viewer.js'
import type { Viewer } from '../../../src/core/addressee.js'
import { createPolicySource } from './github-read/policy-source.js'
import type { Ceiling } from '../../../src/policy/ceiling.js'
import { EMPTY_DEFAULT_CONFIG, loadDefaultConfig } from '../../../src/policy/default-config.js'
import type { PolicySnapshot } from '../../../src/core/model.js'
import type { PolicyValues } from '../../../src/policy/keys.js'
import { STATE_URL_ENV } from '../../../src/state/state-store.js'
import { createHealth } from '../../../src/core/health.js'
import { openStateStore } from '../../../src/state/open-state-store.js'
import { storeProbeOf } from '../../../src/state/store-health.js'
import { hubReadiness } from './readiness-live.ts'
import { BUILD_ID, PICKER_VERSION } from '../../../src/version.js'
import type { StoredAccountUsage } from '../../../src/usage/store.js'
import { claudeSwapOnPath, hubAccountsOf, laneFromInstances, parseSwapList, selectModel, realSwapList } from '../../../src/model-select/index.js'
import { openRouterDeps } from '../../../src/model-select/openrouter-key.js'
import { weekBaselineFile } from '../../../src/model-select/week-baseline-store.js'
import { fetchIssueAsync } from '../../../src/producer/issue-graph/fetch.js'
import { readInstanceAccounts } from '../../../src/t3/provider-cache.js'
import { layerModelSelect } from '../../../src/model-select/layer.js'
import { escalationCellOf } from '../../../src/model-select/table.js'
import { MODEL_SELECT_KEY } from '../../../src/model-select/store.js'
import type { ModelSelectConfig } from '../../../src/model-select/types.js'
import type { StateStore } from '../../../src/state/state-store.js'
import { readSharedPrefs } from './settings-services.ts'
import { readOnlyView } from './ledger-sync.ts'
import { dirname } from 'node:path'
import { startLogRotation } from '../../../src/adapters/log-rotation.js'
import { REGISTERED_RUNNERS, createHubOwnerLeases, parseAutomationClasses, type AutomationClass } from '../../core/src/automation-owner.js'
import { holderId } from '../../core/src/lease.js'
import { createModelPolicy } from '../../../src/config/model-policy.js'
import { createRepoPolicy } from '../../../src/config/repo-policy.js'
import { resolveProviders } from '../../../src/t3/provider-cache.js'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import type { ApprovedCard } from '../../../src/core/approved-cards.ts'
import { resolveDocsPath, resolvePagePaths } from '../../../src/cli/page-paths.ts'
import { createDocsSource } from './docs-source.ts'
import { messageInputsOf } from './message-inputs-live.ts'
import { startOwnerLeaseLoop } from './owner-lease-loop.ts'
import { envFromFile } from '../../../src/model-select/env-file.ts'
import { createLiveNightlyEvals } from './nightly-evals-live.ts'
import { awsBilling, slopSource, transcriptFiles } from './audit-sources-live.ts'
import type { SourcedRepo } from './audit-sources.ts'
import { transcriptRoots } from '../../../src/producer/threads/transcripts.js'
import { startHubServer, type HubServeOptions } from './serve.ts'
import { startShutdownDeadline } from './shutdown-deadline.ts'
import type { HubServeCliOptions } from './cli.ts'
import { hubRelaySource } from './hub-relay.ts'
import { createHeapReader, createProcessProbe } from './hub-resource-live.ts'
import { githubInputsOf } from './github-inputs-live.ts'
import { parsedModelSelect, repoOfProject } from './settings-card-services.ts'
import { createTemplateOps } from '../../../src/templates/template-ops.js'
import { createTemplateSource } from '../../../src/templates/template-source.js'
import { createViewOps } from '../../../src/templates/view-ops.js'
import { stampConsole } from './log-stamp.ts'
import { watchLoopLag } from './loop-lag.ts'
import { createFreezeProfiler } from './freeze-profile.ts'
import { LIVE_COMPUTE_REST_RATIO, LIVE_MIN_RECOMPUTE_MS } from './rows-service.ts'

/** The port `hub serve` binds when `--port` is absent; the launchd job and its `tailscale serve` line use the same one. */
const DEFAULT_HUB_PORT = 8977
/**
 * #2113: the pages that may read the hub from another origin. #4128: none by default, since the hub serves its own page and no bridge page reads it;
 * `DOCKETSHIP_HUB_CORS_ORIGINS` (comma-separated) lists the origins of any other page that does.
 */
const DEFAULT_CORS_ORIGINS: readonly string[] = []
const REGISTRY_TTL_MS = 60_000
const VIEWER_TTL_MS = 10 * 60_000
const VIEWER_RETRY_MS = 30_000

/** docketship#2347: the setup page's GitHub step, as `gh api user` on the hub machine answers it: the signed-in login, or the reason `gh` gave none. */
export function githubCheckOf(gh: Pick<GitHubPort, 'run'>): () => Promise<{ login: string | null; problem: string | null }> {
  return async () => {
    try {
      const login = (await gh.run(['api', 'user', '--jq', '.login'])).stdout.trim()
      return login === '' ? { login: null, problem: 'gh answered no login; run gh auth login on the hub machine' } : { login, problem: null }
    } catch (error) {
      return { login: null, problem: `gh is not signed in on the hub machine (${error instanceof Error ? error.message : String(error)}); run gh auth login there` }
    }
  }
}

/** The lines of a `gh` answer that name something, trimmed. */
const linesOf = (out: string): string[] => out.split('\n').map((line) => line.trim()).filter((line) => line !== '')

const REPO_LIST_FLAGS = ['--limit', '200', '--no-archived', '--json', 'nameWithOwner', '--jq', '.[].nameWithOwner']

/**
 * docketship#2416, #2601: the setup page's Repos step, as `gh` on the hub machine names the signed-in user's repos (`gh repo list`) and then each GitHub organisation the user belongs to (`gh api user/orgs`, one `gh repo list <org>` each).
 * Each list is not archived and the first 200. A repo two lists name appears once, in the first list's spelling. A failed own-repo list answers no repos and gh's own text; a failed organisation read keeps every list that succeeded and names the failure, so the registry's repos still show.
 */
export function githubReposOf(gh: Pick<GitHubPort, 'run'>): () => Promise<{ repos: string[]; problem: string | null }> {
  const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))
  return async () => {
    let own: string[]
    try {
      own = linesOf((await gh.run(['repo', 'list', ...REPO_LIST_FLAGS])).stdout)
    } catch (error) {
      return { repos: [], problem: `gh repo list failed on the hub machine: ${message(error)}` }
    }
    const repos = [...own]
    const seen = new Set(own.map((repo) => repo.toLowerCase()))
    const problems: string[] = []
    let orgs: string[] = []
    try {
      orgs = linesOf((await gh.run(['api', 'user/orgs', '--paginate', '--jq', '.[].login'])).stdout)
    } catch (error) {
      problems.push(`gh api user/orgs failed on the hub machine, so organisation repos are not listed: ${message(error)}`)
    }
    for (const org of orgs) {
      try {
        for (const repo of linesOf((await gh.run(['repo', 'list', org, ...REPO_LIST_FLAGS])).stdout)) {
          if (!seen.has(repo.toLowerCase())) {
            seen.add(repo.toLowerCase())
            repos.push(repo)
          }
        }
      } catch (error) {
        problems.push(`gh repo list ${org} failed on the hub machine: ${message(error)}`)
      }
    }
    return { repos, problem: problems.length === 0 ? null : problems.join('; ') }
  }
}

/**
 * docketship#2416: the config with the registry path the hub writes to. The hub reads and writes `projects.json` in the config directory when the config names no path; a file that does not exist still reads as no registry (#2348),
 * and the setup page's Go creates it with the first repo it adds.
 */
export function withHubRegistryPath(config: ReturnType<typeof loadConfig>): ReturnType<typeof loadConfig> & { registryPath: string } {
  return { ...config, registryPath: config.registryPath ?? join(DEFAULT_CONFIG_DIR, 'projects.json') }
}

/**
 * The registry's projects, layered with the default config the way the bridge reads them, re-read at most once a minute. A registry that cannot be read keeps the last good list.
 * The repo allowlist and the policy snapshot both come from this one read.
 */
export function registryProjects(config: ReturnType<typeof loadConfig>, log: (message: string) => void): (() => RegistryProject[]) & { refresh(): void } {
  let held: { at: number; projects: RegistryProject[] } | undefined
  /** docketship#2416: the next read goes to the file, so a repo the setup page just added shows at once. The last good list stays as the fallback. */
  const refresh = (): void => {
    if (held !== undefined) held = { ...held, at: Number.NEGATIVE_INFINITY }
  }
  return Object.assign(() => {
    const at = Date.now()
    if (held !== undefined && at - held.at < REGISTRY_TTL_MS) return held.projects
    try {
      const defaults = config.defaultConfigPath === undefined ? EMPTY_DEFAULT_CONFIG : loadDefaultConfig(config.defaultConfigPath)
      held = { at, projects: readRegistry(config.registryPath, defaults, layoutFor(config)) }
    } catch (error) {
      log(`hub: registry unreadable (${error instanceof Error ? error.message : String(error)}); keeping ${held?.projects.length ?? 0} projects`)
      held = { at, projects: held?.projects ?? [] }
    }
    return held.projects
  }, { refresh })
}

/**
 * The registry projects that track a GitHub repo, as the bridge's `trackedProjects` lists them (checkout path and `owner/repo`). The page's `project` is that checkout path.
 * A path is machine-relative: the registry's `layoutFor(config)` expands it under the hub machine's home, and both machines keep the same ~/Sites layout, so the paths agree.
 */
export function trackedProjectsOf(projects: () => RegistryProject[]): () => Array<{ dir: string; repo: string }> {
  return () => projects().flatMap((project) => {
    const repo = parseGithubRepo(project.tracker ?? null)
    return repo === null ? [] : [{ dir: project.dir, repo }]
  })
}

/**
 * docketship#408: the registry repos as the nightly scores beyond GitHub read them: `owner/repo`, the checkout, and the cloud profile the entry names.
 * `evalRepos` is the subset whose checkout holds `evals/run.ts`, the repos the night's eval run covers.
 */
export function auditSourcedReposOf(projects: () => RegistryProject[], hasEvals: (dir: string) => boolean = (dir) => existsSync(join(dir, 'evals', 'run.ts'))): { repos: () => SourcedRepo[]; evalRepos: () => string[] } {
  const repos = (): SourcedRepo[] =>
    projects().flatMap((project) => {
      const repo = parseGithubRepo(project.tracker ?? null)
      return repo === null ? [] : [{ repo, ...(project.dir === '' ? {} : { dir: project.dir }), ...(project.cloud_profile === undefined ? {} : { cloudProfile: project.cloud_profile }) }]
    })
  return { repos, evalRepos: () => repos().flatMap((entry) => (entry.dir !== undefined && hasEvals(entry.dir) ? [entry.repo] : [])) }
}

/** Epic prefixes by repo from the develop commit of the registry checkout that tracks it, as the bridge's ladder ids read them. An unreadable commit warns and leaves the GitHub-side prefix. */
export function epicPrefixesOf(projects: () => RegistryProject[], log: (message: string) => void, readRefFile?: RefFileReader): (repo: string) => ReadonlyMap<number, string> | undefined {
  return (repo) => {
    try {
      const project = projects().find((candidate) => parseGithubRepo(candidate.tracker ?? null)?.toLowerCase() === repo.toLowerCase())
      return project === undefined ? undefined : readDevelopEpicPrefixes(project.dir, repo, undefined, readRefFile)
    } catch (error) {
      log(`hub: develop's docs/goals epic prefixes unreadable for ${repo} (${error instanceof Error ? error.message : String(error)}); ladder ids fall back to the GitHub-side prefix`)
      return undefined
    }
  }
}

/**
 * #2109: the label the page shows for a machine. The agent reports its host name as `machineId`; the bridge shows another machine by the `localLabel` of that machine's config, else its host name.
 * The hub reads one config, so `localLabel` names the hub's own machine and every other machine shows its `machineId`. A custom label on another machine needs the agent to report one (not in the agent link yet).
 */
export function machineLabelOf(localLabel: string | undefined, ownMachineId: string): (machineId: string) => string {
  return (machineId) => (machineId === ownMachineId && localLabel !== undefined ? localLabel : machineId)
}

/**
 * docketship#2124: the page's `environmentLabels`, keyed by config environment id as the bridge keys it (`environmentClients` in `wire-automation.ts`): `local` (the config's `localLabel`)
 * and each configured remote. The bridge drops a remote whose token variable is unset; the hub holds no T3 tokens, so it lists every configured remote. Environments linked through T3 Connect are not in it.
 */
export function environmentLabelsOf(config: { localLabel?: string | undefined; environments?: ReadonlyArray<{ id: string; label: string }> | undefined }): Record<string, string> {
  return { [LOCAL_ENVIRONMENT_ID]: config.localLabel ?? LOCAL_ENVIRONMENT_LABEL, ...Object.fromEntries((config.environments ?? []).map((environment) => [environment.id, environment.label])) }
}

/**
 * docketship#4088: the workspace ceiling, read from the default config on each call. A default config that cannot be read keeps the last ceiling read, so a bad edit never lifts the cap.
 * The registry reader's last-good fallback does the same for the project list.
 */
export function ceilingOf(config: Pick<ReturnType<typeof loadConfig>, 'defaultConfigPath'>, log: (message: string) => void): () => Ceiling | undefined {
  let last: Ceiling | undefined
  return () => {
    if (config.defaultConfigPath === undefined) return undefined
    try {
      last = loadDefaultConfig(config.defaultConfigPath).ceiling
    } catch (error) {
      log(`hub: default config unreadable (${error instanceof Error ? error.message : String(error)}); keeping the last ceiling`)
    }
    return last
  }
}

/** The policy snapshot `deriveRows` reads, built by the bridge's own `createPolicySource` over the cached registry, at most once a minute. A repo's committed override file comes from the hub's backfill (`repoFile`), as the bridge's reader supplies it (#2082). */
function policyOf(projects: () => RegistryProject[], log: (message: string) => void, repoFile: (repo: string) => PolicyValues | null, ceiling: () => Ceiling | undefined): (() => PolicySnapshot) & { version: () => number } {
  const source = createPolicySource({ projects, repoFile, ceiling, warn: log })
  let held: { at: number; snapshot: PolicySnapshot; json: string } | undefined
  // docketship#145: the rows stamp reads a version, not the snapshot. The version moves when a rebuild (at most once a minute) yields a snapshot whose JSON differs from the held one.
  let version = 0
  const read = (): PolicySnapshot => {
    const at = Date.now()
    if (held === undefined || at - held.at >= REGISTRY_TTL_MS) {
      const snapshot = source.snapshot()
      const json = JSON.stringify(snapshot)
      if (held?.json !== json) version += 1
      held = { at, snapshot, json }
    }
    return held.snapshot
  }
  return Object.assign(read, {
    version: (): number => {
      read()
      return version
    },
  })
}

/**
 * #2103: the viewer the rows' rewrite reads, resolved by the bridge's own `createViewerReader` (default config members plus the `gh` login) through the hub's `gh`, and held ten minutes.
 * A hub whose `gh` has no login (an App token) resolves none, so rows stay as derived. docketship#2359: `access` is the same read as `GET /api/me/viewer` answers it (login, role, read-only flag), so
 * the page's role and the rows' rewrite come from one `gh` read; it throws when the read failed and is not yet due again.
 */
function viewerOf(config: ReturnType<typeof loadConfig>, gh: Parameters<typeof createViewerReader>[0]['gh']): { viewer: () => Promise<Viewer | null>; access: () => Promise<ViewerAccess> } {
  const read = createViewerReader({ defaultConfigPath: config.defaultConfigPath, gh })
  let held: { at: number; ttl: number; access: ViewerAccess | null } | undefined
  let reading: Promise<ViewerAccess | null> | undefined
  const current = async (): Promise<ViewerAccess | null> => {
    const at = Date.now()
    if (held !== undefined && at - held.at < held.ttl) return held.access
    // Concurrent stamps share one read; a failed read is retried after VIEWER_RETRY_MS, so one gh error does not hide the rewrite for the full TTL.
    reading ??= read()
      .then((access): { access: ViewerAccess | null; ttl: number } => ({ access, ttl: VIEWER_TTL_MS }))
      .catch((): { access: ViewerAccess | null; ttl: number } => ({ access: null, ttl: VIEWER_RETRY_MS }))
      .then(({ access, ttl }) => {
        held = { at, ttl, access }
        reading = undefined
        return access
      })
    return reading
  }
  return {
    viewer: async () => {
      const access = await current()
      return access === null || access.login === null ? null : { login: access.login, role: access.role }
    },
    access: async () => {
      const access = await current()
      if (access === null) throw new Error('the viewer could not be read (gh or the member list failed)')
      return access
    },
  }
}

/** #2358: the page `vite build` wrote at <outDir>/page/, beside the bundle this code runs from (the bridge reads the same two files, `src/cli/page-paths.ts`). Read on each request, so a rebuild shows without a restart. */
const builtPage = (sentryDsn: string | undefined, origin: string | undefined): NonNullable<HubServeOptions['page']> => {
  const { pageScriptPath, pageStylePath } = resolvePagePaths(import.meta.url)
  return { script: cachedTextFile(pageScriptPath), style: cachedTextFile(pageStylePath), buildId: BUILD_ID, docs: createDocsSource(resolveDocsPath(import.meta.url)), ...(sentryDsn === undefined ? {} : { sentryDsn }), ...(origin === undefined ? {} : { origin }) }
}

export const corsOriginsOf = (raw: string | undefined): readonly string[] => (raw === undefined || raw.trim() === '' ? DEFAULT_CORS_ORIGINS : raw.split(',').map((origin) => origin.trim()).filter((origin) => origin !== ''))

/**
 * docketship#4067: the cards the owner approved, from `needs-approved.json` beside the prefs file (a JSON array of `ApprovedCard`). The file is read again when its modification time changes; a missing or
 * unreadable file means no approved cards.
 */
function approvedCardsOf(path: string): () => readonly ApprovedCard[] {
  let held: { mtimeMs: number; cards: ApprovedCard[] } | undefined
  return () => {
    try {
      const { mtimeMs } = statSync(path)
      if (held?.mtimeMs !== mtimeMs) {
        const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
        held = { mtimeMs, cards: Array.isArray(parsed) ? (parsed as ApprovedCard[]) : [] }
      }
      return held.cards
    } catch {
      return []
    }
  }
}

/** docketship#4067: one POST to TypeSafe's System One API with `TYPESAFE_API_KEY` (the bridge environment, else `~/.config/docketship/env`). Without the key the call throws, so a thread's ask keeps its words. */
function typesafeCallOf(config: ReturnType<typeof loadConfig>): (body: object) => Promise<unknown> {
  return async (body) => {
    const apiKey = envFromFile(process.env, join(dirname(config.prefsPath), 'env')).TYPESAFE_API_KEY
    if (apiKey === undefined || apiKey === '') throw new Error('TYPESAFE_API_KEY is unset')
    const res = await fetch('https://api.typesafe.ai/v1/systemone', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) })
    if (!res.ok) throw new Error(`TypeSafe answered ${res.status}`)
    return res.json()
  }
}

/** docketship#200: the Claude Haiku call for a card's reason. `ANTHROPIC_API_KEY` comes from the bridge environment, else `~/.config/docketship/env`, and is read on every call; without it the call throws and the card keeps TypeSafe's wording. */
function cardReasonCallOf(config: ReturnType<typeof loadConfig>): ReturnType<typeof createCardReasonCall> {
  return createCardReasonCall(() => envFromFile(process.env, join(dirname(config.prefsPath), 'env')).ANTHROPIC_API_KEY)
}

/** docketship#225: the Claude Haiku call that reads a card's unstructured ask. It shares the `cardReason` key and Messages API client, parameterized on `CardExtractRequest`. */
function cardExtractCallOf(config: ReturnType<typeof loadConfig>): (body: CardExtractRequest) => Promise<unknown> {
  return createCardReasonCall<CardExtractRequest>(() => envFromFile(process.env, join(dirname(config.prefsPath), 'env')).ANTHROPIC_API_KEY)
}

/** #851, #3316: the OpenRouter key's reads. A key with no weekly budget of its own reads `openrouter.weeklyAllowanceUsd` against a baseline kept beside the prefs file. */
function openRouterDepsOf(config: ReturnType<typeof loadConfig>): ReturnType<typeof openRouterDeps> {
  return openRouterDeps({
    env: process.env,
    envFile: join(dirname(config.prefsPath), 'env'),
    home: homedir(),
    fetch: (...args) => fetch(...args),
    ...(config.openrouter?.weeklyAllowanceUsd === undefined
      ? {}
      : {
          weekly: {
            config: { allowanceUsd: config.openrouter.weeklyAllowanceUsd, weekStarts: config.openrouter.weekStarts ?? 'monday' },
            store: weekBaselineFile(join(dirname(config.prefsPath), 'openrouter-week.json')),
          },
        }),
  })
}

/** docketship#3779: what `launchOptionsOf` reads besides config.json. `store` holds the Settings override (`settings:model-select`); `runSwap` runs `claude-swap list`. Absent: no override, the real runner. */
export interface LaunchWiringDeps {
  store?: StateStore
  runSwap?: () => Promise<string>
}

/**
 * docketship#2231, #2292: the launch verbs' settings, wired from the sources the bridge uses. The model selector is the bridge's, over this machine's env file. The repo policy model is the bridge's
 * `createModelPolicy` over the registry (the hub's press names a repo, so the registry project that tracks it supplies the checkout dir the policy looks up). The brief's Policy line is the bridge's
 * `createRepoPolicy` over the same policy source; the repo's committed override file arrives with `bindRepoFile`, once the hub's GitHub reader exists. The hub has no runner router (the bridge sets none
 * outside tests), so a Start answers "no router configured". The story budget needs the unprefixed shared store, so `startHubServer` builds it.
 */
export function launchOptionsOf(config: ReturnType<typeof loadConfig>, projects: () => RegistryProject[], defaultMachine: string, deps: LaunchWiringDeps = {}): { launch: NonNullable<HubServeOptions['launch']>; bindRepoFile(repoFile: (repo: string) => PolicyValues | null): void; bindHubUsage(read: () => readonly StoredAccountUsage[]): void } {
  const policyModel = createModelPolicy({ registryPath: config.registryPath, providers: () => resolveProviders(config), config, layout: () => layoutFor(config) })
  let repoFile: (repo: string) => PolicyValues | null = () => null
  // docketship#4943: the hub's stored usage readings, bound once `startHubServer` has built its frame samples; empty until then.
  let hubUsage: () => readonly StoredAccountUsage[] = () => []
  const policySource = createPolicySource({ projects, repoFile: (repo) => repoFile(repo), ceiling: ceilingOf(config, () => undefined), warn: () => undefined })
  const runSwap = deps.runSwap ?? realSwapList
  // docketship#3779: the Settings override, read from the shared prefs on every pick as the model-select service reads it, so a save applies to the next pick with no restart.
  const effectiveSelect = async (): Promise<ModelSelectConfig | undefined> => {
    const saved = deps.store === undefined ? undefined : parsedModelSelect((await readSharedPrefs(readOnlyView(deps.store)))[MODEL_SELECT_KEY])
    return layerModelSelect(config.modelSelect, saved)
  }
  const accountMap = async (): Promise<Record<string, string>> => ({
    ...readInstanceAccounts(config.t3CacheDir),
    ...Object.fromEntries(Object.entries((await effectiveSelect())?.accounts ?? {}).map(([email, id]) => [email.toLowerCase(), id])),
  })
  return {
    bindHubUsage: (next) => {
      hubUsage = next
    },
    bindRepoFile: (next) => {
      repoFile = next
    },
    launch: {
      defaultMachine,
      // docketship#3802: a machine's `environments[].instanceMap` (the environment id is the machine id or its hostname's first label, docketship#3822) is the fallback when the account sources name no counterpart instance.
      instanceMaps: (machine) => environmentInstanceMap(config.environments ?? [], machine),
      // The bridge validates a pick against `resolveProviders(config)`: T3's cache when it lists a ready instance, else the config's list. A getter reads it when a launch asks.
      config: { default: config.default, projects: config.projects, get providers() { return resolveProviders(config) }, maxThreads: config.maxThreads },
      modelPolicy: async (repo) => {
        const project = projects().find((candidate) => parseGithubRepo(candidate.tracker ?? null)?.toLowerCase() === repo.toLowerCase())
        return project === undefined ? { reason: `no registry entry tracks ${repo}` } : policyModel(project.dir)
      },
      repoPolicy: createRepoPolicy(policySource),
      // docketship#2474: the bridge's `anyAccount` (src/server/wire-launch.ts): the entry exists when claude-swap is on PATH, and a Start on it runs on the account instance with the most 7-day room.
      anyAccount: {
        // docketship#3784: the instances come from `accountMap` (T3's caches layered under the saved override's `accounts`), since T3's caches no longer carry `auth.email`.
        instances: async () => (claudeSwapOnPath(process.env.PATH) ? Object.values(await accountMap()) : []),
        // docketship#4943: the hub's current readings first, as `selectModel` reads them; claude-swap only when the hub holds none.
        pick: async () => {
          const hub = hubAccountsOf(hubUsage(), Date.now(), defaultMachine)
          return hub === undefined ? laneFromInstances(parseSwapList(await runSwap()), await accountMap(), Infinity)?.instanceId : laneFromInstances(hub.accounts, hub.instances, Infinity)?.instanceId
        },
      },
      // docketship#3835: the escalated Fix's model, read from the Settings override and the config on every launch.
      escalationModel: async () => escalationCellOf(await effectiveSelect(), resolveProviders(config)),
      modelSelect: async (input) => {
        const effective = await effectiveSelect()
        return selectModel(
          {
            env: process.env,
            envFile: join(dirname(config.prefsPath), 'env'),
            fetch: (...args) => fetch(...args),
            runSwap,
            accountInstances: readInstanceAccounts(config.t3CacheDir),
            hubUsage: () => hubUsage(),
            now: () => Date.now(),
            machineId: defaultMachine,
            issueText: async (repo, number) => {
              const read = await fetchIssueAsync(repo, number, ports().github)
              if (read.kind !== 'issue') throw new Error(`${repo}#${number} is not an open issue`)
              return { title: read.issue.title, body: read.issue.body, labels: read.issue.labels }
            },
            ...(effective === undefined ? {} : { config: effective }),
            ...openRouterDepsOf(config),
          },
          input,
        )
      },
    },
  }
}

/** docketship#5156: the start line of a hub with no usable GitHub App. */
const NO_APP_LINE = 'no GitHub App: the hub polls each tracked repo through the gh login every 15 minutes; docketship github-app register adds events within seconds'

/**
 * `hub serve`: the live hub on 127.0.0.1 over its state store, fed by the GitHub relay when the hub has a relay session. Returns when SIGTERM or SIGINT stops it.
 * docketship#5214: `exit` ends the process when the shutdown passes SHUTDOWN_DEADLINE_MS (`shutdown-deadline.ts`).
 */
export async function serveLive(options: HubServeCliOptions, untilStopped: () => Promise<void>, exit: (code: number) => void): Promise<number> {
  // Every line this process logs carries its time (log-stamp.ts).
  stampConsole(console, () => new Date())
  const env = withEnvFile(process.env)
  const token = readEnv(env, 'HUB_TOKEN')
  if (token === undefined) {
    console.error('no token: set DOCKETSHIP_HUB_TOKEN (launchd/install-hub.sh writes one to ~/.config/docketship/env)')
    return 2
  }
  const config = withHubRegistryPath(loadConfig(join(DEFAULT_CONFIG_DIR, 'config.json')))
  // docketship#2610 `hub-resource` and the freeze profiler share the probe, so their files share the heal folder's cap of 5.
  const processProbe = createProcessProbe({ dir: config.stateDir, now: Date.now })
  // docketship#3293: a config with no `owner` reads the account `gh api user` names, so briefs and page strings name that person.
  await bootOwner(config.owner, ports().github, (message) => console.warn(message))
  // docketship#3410: a Run step that names no machine runs on the hub's own machine, the one config `localLabel` names.
  setStepMachine(config.localLabel)
  // docketship#2634: `--state-url` names the hub's own store (a `sqlite:` file); it beats the config's `stateStore.url`, which beats the env variable.
  const stateUrl = options.stateUrl ?? config.stateStore?.url ?? readEnv(env, 'STATE_URL')
  if (stateUrl === undefined || stateUrl === '') {
    console.error(`no state store: set stateStore.url in the config, ${STATE_URL_ENV}, or pass --state-url`)
    return 2
  }
  const log = (message: string): void => console.log(message)
  const classes = parseAutomationClasses(options.automationClasses.join(','))
  if (typeof classes === 'string') {
    console.error(classes)
    return 2
  }
  // The GitHub backfill writes its down state here; `system/health` reports it as `down`.
  const health = createHealth(() => new Date())
  const store = openStateStore(stateUrl)
  const storeProbe = storeProbeOf(stateUrl, store)
  // docketship#2367: the relay is on when the hub's own session file exists (`hub relay-login` writes it) and off with one log line when it does not.
  // The hub never reads the bridge's session file (its refresh token is single-use), and it holds the relay connection only while it owns the `relay:owner` lease.
  const relay = hubRelaySource({ options, config, store, holder: holderId(), log, logError: (message) => console.error(message) })
  if (relay.kind === 'error') return 2
  const source = relay.kind === 'on' ? relay.source : undefined
  // docketship#5156: with no `githubApp` block, or a key file that cannot be read (one line names its path), the hub reads every repo through the `gh` login.
  const broker = startGithubAppBroker(config.githubApp, { log, logError: (message) => console.error(message) })
  if (broker === null) log(NO_APP_LINE)
  // The gap-read child gets this process's environment minus every DOCKETSHIP_ variable (the hub token among them).
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('DOCKETSHIP_')))
  const projects = registryProjects(config, log)
  const viewers = viewerOf(config, ports().github)
  const roleGate = createRoleGate({ defaultConfigPath: config.defaultConfigPath, gh: ports().github, ttlMs: VIEWER_TTL_MS })
  // The gate holds its read for VIEWER_TTL_MS. A read that throws (an unreadable member list) leaves the gate as it was and is not tried again for VIEWER_RETRY_MS, as `viewerOf` does, so a request never spawns a `gh` read.
  let gateRetryAt = 0
  const refreshGate = async (): Promise<void> => {
    if (Date.now() < gateRetryAt) return
    await roleGate.refresh().catch(() => {
      gateRetryAt = Date.now() + VIEWER_RETRY_MS
    })
  }
  const machineLabel = machineLabelOf(config.localLabel, hostname())
  // docketship#2610 `hub-resource`: heap above 95% of the limit asks the hub to stop after the current pass. The hub shuts down as it does on SIGTERM and returns 1; launchd's KeepAlive restarts it.
  let exitReason: string | undefined
  let requestExit: () => void = () => undefined
  const exitRequested = new Promise<void>((resolve) => {
    requestExit = resolve
  })
  const stopped = Promise.race([untilStopped(), exitRequested])
  // docketship#2365: launchd never rotates docketship-hub.{stdout,stderr}.log; the hub copy-truncates them past 10 MB, as the bridge does for its own.
  const logRotation = startLogRotation({ name: 'hub' })
  // docketship#2254, #2255: the owner leases exist before the hub starts, so a class runner on the hub asks `holds` from its first pass.
  const built = new Set<AutomationClass>()
  const owner = createHubOwnerLeases({ store, holder: holderId(), classes, runners: REGISTERED_RUNNERS, canRun: (cls) => built.has(cls), log })
  const launched = launchOptionsOf(config, projects, options.defaultMachine ?? hostname(), { store })
  const personalDir = config.templatesDir ?? join(DEFAULT_CONFIG_DIR, 'templates')
  const curatorOptions = curatorOptionsOf(config, ports().github)
  log(curatorHealthLine(config))
  const hub = await startHubServer({
    automationOwner: owner,
    builtRunners: built,
    port: options.port ?? DEFAULT_HUB_PORT,
    ...(options.host === undefined ? {} : { host: options.host }),
    token,
    version: PICKER_VERSION,
    buildId: BUILD_ID,
    allowCommands: options.allowCommands,
    // docketship#140: text written into the own public repo is masked within one delivery of the write.
    outboundGuard: ownRepoOutboundGuard,
    bindHubUsage: launched.bindHubUsage,
    // docketship#2428: the message class's wake text and nudge switch; the hub reads a wake receipt through the agent link.
    messageInputs: messageInputsOf({ personalDir, gh: ports().github, warn: (message) => console.warn(message) }),
    // docketship#4222: the curator runs only where the config names a model command.
    ...(curatorOptions === undefined ? {} : { curator: curatorOptions }),
    // docketship#370: the clear-day record runs only where the config names the epic.
    ...(config.clearDay === undefined ? {} : { clearDay: config.clearDay }),
    // docketship#2700: the answer pass runs only where the config names a model command.
    ...(config.answerPass === undefined ? {} : { answerPass: { answerer: createCommandAnswerer(config.answerPass.command as [string, ...string[]], config.answerPass.timeoutMs) } }),
    journalDir: join(config.stateDir, 'hub-journal'),
    // STL-4: the row log's daily archive, beside the journal's.
    rowLogArchiveDir: join(config.stateDir, 'row-log-archive'),
    // docketship#405: the status review's nightly eval run writes under `<stateDir>/evals`.
    nightlyEvals: createLiveNightlyEvals(config.stateDir),
    // docketship#408: the nightly review also records cloud-cost, tool-wait, eval-pass and slop-matches for each repo that has the source.
    auditSources: {
      ...auditSourcedReposOf(projects),
      billing: awsBilling((file, args, opts) => ports().env.run(file, args, opts), () => new Date(Date.now())),
      transcripts: transcriptFiles(transcriptRoots),
      slop: slopSource((file, args, opts) => ports().env.run(file, args, opts)),
    },
    // docketship#3986: `GET /api/hub-resource/heap`.
    heap: createHeapReader(),
    resource: {
      probe: processProbe,
      random: Math.random,
      schedule: (run, delayMs) => {
        const timer = setTimeout(run, delayMs)
        return () => clearTimeout(timer)
      },
      exit: (reason) => {
        exitReason = reason
        requestExit()
      },
    },
    // #2584 P2: SQLite is the only writer of issues, PRs, threads and the `launch` and `automation` ledger records (docketship#5579); the hub closes the store on stop.
    hubStore: openHubStore({ path: options.storePath ?? join(config.stateDir, 'hub.sqlite') }),
    incrementalDerive: options.incrementalDerive,
    writeSamples: options.writeSamples,
    ...(config.usage === undefined ? {} : { usageAliases: config.usage.aliases }),
    // docketship#409: the audit bands of the config, and the workspace's private audit rules file (appended to each audit brief; absent file: no rules).
    ...(config.audits === undefined ? {} : { auditBands: config.audits.bands }),
    auditRules: async () => {
      try {
        return await readFile(join(DEFAULT_CONFIG_DIR, 'audits', 'rules.md'), 'utf8')
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null
        throw error
      }
    },
    // #3318: `GET /api/runway`'s OpenRouter week: the key's weekly budget, or null when the key reports none.
    openrouterBudget: async () => {
      const key = await openRouterDepsOf(config).openRouterKey?.()
      return key?.weekly === undefined ? null : { ...key.weekly, ...(key.keyId === undefined ? {} : { keyId: key.keyId }) }
    },
    corsOrigins: corsOriginsOf(readEnv(env, 'HUB_CORS_ORIGINS')),
    ...(config.t3Origins === undefined ? {} : { t3Origins: config.t3Origins }),
    // The page's Sentry DSN comes from the hub's env or env file (`DOCKETSHIP_SENTRY_DSN`), so a DSN needs no rebuild of the page.
    page: builtPage(readEnv(env, 'SENTRY_DSN'), config.hub?.origin),
    store,
    storeProbe,
    readiness: hubReadiness({ config, storeProbe, platform: process.platform, now: () => new Date() }),
    health,
    environmentLabels: () => environmentLabelsOf(config),
    ...(source === undefined ? {} : { source }),
    ...(relay.kind === 'on' ? { relayLease: relay.lease, relaySessionPath: relay.sessionPath } : {}),
    ...(broker === null ? {} : { broker }),
    gh: ports().github,
    baseEnv,
    // docketship#2257: the github class's registry-backed inputs (`serve.ts` supplies the rest).
    githubInputs: githubInputsOf({ projects, knownEpics: epicPrefixesOf(projects, log) }),
    repos: () => projects().flatMap((project) => parseGithubRepo(project.tracker ?? null) ?? []),
    viewer: async () => {
      await refreshGate()
      return viewers.viewer()
    },
    // docketship#2359: the page's `GET /api/me/viewer` and `GET /api/limits/providers` read the same viewer and the config's model-select override. The hub has no updater, so it names no problem.
    // docketship#2360: the Settings cards. The `machine` limits block lives under the hub machine's name; templates and views are files on this machine, as they are on a bridge.
    settings: {
      access: viewers.access,
      // docketship#2347: the setup page's GitHub step asks the hub machine's `gh` who is signed in.
      github: githubCheckOf(ports().github),
      // docketship#5156: the Polling card reads NO APP and names the gh login when the hub has no usable App key.
      githubApp: broker !== null,
      // docketship#5197: `setup --hub-only` marks the config; section 2 of /v2/setup then shows HUB ONLY · NO AGENT and the pairing step first.
      hubOnly: config.hubOnly === true,
      // docketship#2416: the Repos step offers the user's GitHub repos, and Go adds a chosen one the registry lacks to `projects.json`.
      githubRepos: githubReposOf(ports().github),
      // docketship#2350: the first-run walkthrough files its sample epic and story with the hub machine's `gh`.
      walkthroughGh: ports().github,
      addToRegistry: async (repos) => {
        addRegistryRepos(config.registryPath, repos)
        projects.refresh()
      },
      ...(config.modelSelect === undefined ? {} : { modelSelect: () => config.modelSelect }),
      host: options.defaultMachine ?? hostname(),
      ...(config.maxThreads === undefined ? {} : { configMaxThreads: config.maxThreads }),
      templates: createTemplateOps({
        personalDir,
        source: createTemplateSource({ personalDir, gh: ports().github, warn: (message) => console.warn(message) }),
        repoOfProject: (project) => repoOfProject(trackedProjectsOf(projects), project),
      }),
      ...(config.localConfigPath === undefined ? {} : { views: createViewOps({ localConfigPath: config.localConfigPath, ...(config.defaultConfigPath === undefined ? {} : { defaultConfigPath: config.defaultConfigPath }), viewer: viewers.access }) }),
    },
    // docketship#2231: the launch verbs. The hub's own machine runs a press with no environment id unless `--default-machine` names another; the selector is the bridge's, over this machine's env file.
    launch: launched.launch,
    // A live hub recomputes its rows at most once a second while rows are held; reads in between get the held rows (hub saturation, 2026-11-09).
    rows: { projects: trackedProjectsOf(projects), roleGate, askRewrite: typesafeCallOf(config), recommendationPick: typesafeCallOf(config), cardReason: cardReasonCallOf(config), cardExtract: cardExtractCallOf(config), approvedCards: approvedCardsOf(join(dirname(config.prefsPath), 'needs-approved.json')), epicPrefixes: epicPrefixesOf(projects, log), machineLabel, minRecomputeMs: LIVE_MIN_RECOMPUTE_MS, computeRestRatio: LIVE_COMPUTE_REST_RATIO },
    policyFor: (repoFile) => {
      launched.bindRepoFile(repoFile)
      return policyOf(projects, log, repoFile, ceilingOf(config, log))
    },
    log,
  })
  // docketship#5215: the line names the address the socket bound (`--host 0.0.0.0` logs 0.0.0.0); `hub.url` is the loopback URL a caller on this machine uses.
  const bound = `http://${hub.host.includes(':') ? `[${hub.host}]` : hub.host}:${hub.port}`
  log(`hub listening on ${bound} (state ${stateUrl}, keys under hub:, relay ${source === undefined ? 'off, backfill every 15 minutes' : 'on'}, app broker ${broker === null ? 'off' : 'on'})`)
  for (const cls of owner.refused()) log(`automation class ${cls} refused: the hub has no runner for it (none registered, or not built: settle needs --allow-commands, github needs every input wired), so the bridges keep running it`)
  // docketship#2254: the hub owns each listed class while it renews the lease; a class it fails to renew goes back to the bridges. It runs no rule of that class yet.
  const ownerLoop = await startOwnerLeaseLoop({ owner, classes, log, warn: (message) => console.warn(message) })
  // A line per minute in which the event loop stalled over 1 s (loop-lag.ts), so a run of agent reply timeouts shows whether the hub's own loop was blocked.
  const loopDelay = monitorEventLoopDelay({ resolution: 20 })
  loopDelay.enable()
  // A minute with a freeze over 5 s starts a 10-minute CPU profile (freeze-profile.ts), at most one per 2 h.
  const freezeProfiler = createFreezeProfiler({ profile: (ms) => processProbe.profile(ms), log, now: Date.now })
  const stopLoopLag = watchLoopLag({
    delay: { maxMs: () => loopDelay.max / 1e6, p99Ms: () => loopDelay.percentile(99) / 1e6, reset: () => loopDelay.reset() },
    log,
    onFreeze: (maxMs) => freezeProfiler.onFreeze(maxMs),
    timers: { setInterval: (run, ms) => setInterval(run, ms).unref(), clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>) },
  })
  await stopped
  // docketship#5214: the shutdown gets SHUTDOWN_DEADLINE_MS; a step still running then is logged by name and the process exits.
  const deadline = startShutdownDeadline({
    log: (line) => console.error(line),
    exit,
    schedule: (run, ms) => {
      const timer = setTimeout(run, ms).unref()
      return () => clearTimeout(timer)
    },
    openHandles: () => process.getActiveResourcesInfo(),
  })
  log(`hub stopping (${exitReason ?? 'signal'})`)
  deadline.step('loops')
  stopLoopLag()
  loopDelay.disable()
  logRotation.stop()
  ownerLoop.stop()
  deadline.step('automation owner lease release')
  await owner.releaseAll().catch((error: unknown) => console.warn(`automation owner lease release failed: ${error instanceof Error ? error.message : String(error)}`))
  await hub.stop((step) => deadline.step(`hub: ${step}`))
  const code = exitReason === undefined ? 0 : 1
  deadline.finished(code)
  return code
}

/** Caches a built page asset in memory by its mtime so steady-state reads skip disk I/O while rebuilds still show without a restart. */
function cachedTextFile(path: string): () => Promise<string> {
  let held: { mtimeMs: number; size: number; text: string } | undefined
  return async () => {
    const info = await stat(path)
    if (held !== undefined && held.mtimeMs === info.mtimeMs && held.size === info.size) return held.text
    const text = await readFile(path, 'utf8')
    held = { mtimeMs: info.mtimeMs, size: info.size, text }
    return text
  }
}

