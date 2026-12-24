// #2061: the real T3 wiring behind `docketship agent run`; cli-main.ts loads it with a dynamic import only once the arguments pass.
import { randomUUID } from 'node:crypto'
import { watchT3Db } from '../../../src/t3/db-watch.js'
import { ports } from '../../../src/ports/index.js'
import { createT3Harness, type SessionHarness } from '../../../src/harness/index.js'
import { createT3Client, type T3Client } from '../../../src/t3/client.js'
import { defaultT3DbPath } from '../../../src/t3/db.js'
import { T3Error } from '../../../src/t3/errors.js'
import { listPendingUserInputIdsFromDb } from '../../../src/t3/pending-requests-db.js'
import { openThreadLink, t3AppName } from '../../../src/t3/open-thread.js'
import { readLocalT3Origin } from '../../../src/t3/runtime-url.js'
import { join } from 'node:path'
import { BATCH_LOG_DIR } from '../../../src/core/batch-check-commands.js'
import type { Config } from '../../../src/config/config.js'
import { nodeGitRunner } from '../../../src/producer/common/git.js'
import type { AgentHarnessKind, AgentT3 } from './cli.js'
import { createT3Commands } from './commands.js'
import { normalizeProject } from '../../../src/config/project-path.js'
import { createLocalJourneys } from './local-wiring.js'
import { createCheckRuns } from './check-runs.js'
import { createVerifyRuns } from './verify-runs.js'
import { readThreadDigest } from './thread-digest.js'
import { realMachineOps } from './machine-live.js'
import { registryCheckouts } from './registry-checkout.js'
import { realClaudeCode } from './claude-live.js'
import { executeDoneCheck, realDoneCheckIo } from '../../../src/done-check/done-check.js'
import { createT3ThreadReader } from './reader.js'
import { ownerSawSince } from './source/t3-source.js'
import { OWNER_QUIET_MS } from '../../../src/core/closed-sweep.js'

const DOCKER_TIMEOUT_MS = 5 * 60_000

/** #2066: a whole-window read costs 5 s and leaves about 100 MB of freed heap that the process keeps; the agent takes one every 5 minutes (the bridge: every minute) and reads changes by `updated_at` between them. */
const FULL_READ_EVERY_MS = 5 * 60_000

/**
 * docketship#4121: the collection after a full read; docketship#4022: the reader runs it in the read that took the whole window. `globalThis.gc` exists only under `--expose-gc` (the agent's launchd job sets it); a run without the flag collects nothing.
 * `last-resort` compacts old space and returns the freed pages. On a replica with about 5,800 threads, RSS after a plain `gc()` read 197 MB and after this one 141 MB, for about 35 ms of work every 5 minutes.
 */
export const heapCollectionOption = (gc: typeof globalThis.gc): { collectGarbage?: () => void } =>
  gc === undefined ? {} : { collectGarbage: () => void gc({ type: 'major', execution: 'sync', flavor: 'last-resort' }) }

/** #2255: the agent archives a quiet settled thread only when the config the bridge reads (`archiveQuietThreads`) says so. */
export const archiveQuietOption = (config: { archiveQuietThreads?: boolean | undefined }): { archiveQuiet?: true } => (config.archiveQuietThreads === true ? { archiveQuiet: true } : {})

/** docketship#2744: this machine's T3 origin, read per request. A T3 that is down throws a `T3Error` with outcome `unreachable`, so the agent answers `t3-unreachable` (the transient code the hub retries), not `internal`. */
export function liveT3Origin(read: () => string | undefined = readLocalT3Origin): string {
  const found = read()
  if (found === undefined) throw new T3Error('no T3 is running on this machine (no live ~/.t3/userdata/server-runtime.json)', { outcome: 'unreachable' })
  return found
}

/** The client for the T3 on this machine: the origin is read per request, and #4375 the task list comes from T3's database when T3 has no call for it. */
export function localT3Client(token: string, origin: () => string = () => liveT3Origin()): T3Client {
  return createT3Client({ baseUrl: readLocalT3Origin() ?? 'http://127.0.0.1:1', liveBaseUrl: origin, token, localDbPath: defaultT3DbPath() })
}

/** The T3 on this machine: its `statev2.sqlite` through the bridge's reader, and its HTTP and RPC API (DOCKETSHIP_TOKEN, the T3 session token) through the bridge's client. */
export async function realT3(env: NodeJS.ProcessEnv, hub: string, readConfig: () => Config, options: { harness?: AgentHarnessKind } = {}): Promise<AgentT3> {
  // docketship#5573: `--harness claude-code` has no T3 behind it, so it needs no T3 session token, client or database.
  if (options.harness === 'claude-code') return realClaudeCode({ hub, readConfig })
  const token = env.DOCKETSHIP_TOKEN
  if (token === undefined || token === '') throw new Error('DOCKETSHIP_TOKEN is not set (the T3 session token the bridge uses)')
  const client = localT3Client(token)
  let environmentId: string | null = null
  try {
    environmentId = (await client.environment()).environmentId ?? null
  } catch (error) {
    console.warn(`agent: T3 environment id unavailable (${error instanceof Error ? error.message : String(error)}); open links wait for a restart`)
  }
  // docketship#2231: a launch that asks this machine to prepare its worktree finds the repo's checkout in the registry, read when the launch arrives.
  const config = readConfig()
  const { registryProjects, checkoutFor } = registryCheckouts(config)
  // docketship#4012: `journey-run` builds scratch worktrees of this machine's docketship checkout, found in the registry on the first run. The host and its one-build-per-sha cache live as long as the agent.
  const { journeys, close: closeJourneys } = createLocalJourneys(checkoutFor)
  // portable-loop.md T-series: the harness-agnostic view of this machine's sessions. A caller that holds a `SessionHarness` never imports `src/t3/`.
  const t3Harness = (): SessionHarness =>
    createT3Harness({
      client,
      newId: randomUUID,
      environmentId: () => environmentId,
      projectIdFor: async (cwd) => {
        if (cwd === undefined) throw new Error('a T3 session needs a cwd to find its project')
        const want = normalizeProject(cwd)
        const project = (await client.shell()).projects.find((p) => normalizeProject(p.workspaceRoot) === want)
        if (project === undefined) throw new Error(`no T3 project has workspaceRoot ${cwd}`)
        return project.id
      },
      defaultModel: config.default.modelSelection,
      runtimeMode: config.default.runtimeMode,
      interactionMode: config.default.interactionMode,
    })
  const harness = t3Harness()
  const readHostResources = client.hostResources?.bind(client)
  const readProviders = client.serverConfigUsage?.bind(client)
  return {
    reader: createT3ThreadReader({ dbPath: defaultT3DbPath(), now: () => new Date(), warn: (message) => console.warn(message), fullReadEveryMs: FULL_READ_EVERY_MS, ...(client.backgroundTasks === undefined ? {} : { backgroundTasks: () => client.backgroundTasks!() }), ...heapCollectionOption(globalThis.gc) }),
    commands: createT3Commands({
      client,
      newId: randomUUID,
      openThread: (link) => openThreadLink(link, { appName: t3AppName(), run: async (command, args) => void (await ports().env.run(command, args)) }),
      environmentId: () => environmentId,
      warn: (message) => console.warn(message),
      pendingUserInputIds: (threadId) => listPendingUserInputIdsFromDb(threadId),
      ownerSawRecently: (threadId) => ownerSawSince(defaultT3DbPath(), threadId, new Date().getTime() - OWNER_QUIET_MS),
      // docketship#4221: the transcript digest the hub's curator reads; the transcript stays on this machine.
      digest: (threadId) => readThreadDigest(defaultT3DbPath(), threadId),
      ...archiveQuietOption(config),
      ...(config.maxConcurrentChecks === undefined ? {} : { maxConcurrentChecks: config.maxConcurrentChecks }),
      checks: createCheckRuns({ projects: registryProjects, execute: executeDoneCheck, io: realDoneCheckIo, now: () => new Date(), batchLogDir: join(config.stateDir, BATCH_LOG_DIR) }),
      // docketship#4089: a repo's verify command, run in the worktree that holds a thread's branch.
      verify: createVerifyRuns(),
      // #2361: the setup, theme and settings reads the bridge's routes serve, answered to the hub.
      machine: realMachineOps({ config, client, hub }),
      journeys,
      // docketship#4108: the thread containers of a `sandbox: container` repo. A first run pulls the image, so the limit is 5 minutes.
      docker: { run: (args, opts) => ports().env.run('docker', args, { timeoutMs: DOCKER_TIMEOUT_MS, ...opts }) },
      worktrees: { git: nodeGitRunner(), checkoutFor, stateDir: config.stateDir, now: () => new Date().toISOString(), clonesDir: join(config.stateDir, 'clones') },
    }),
    environmentId,
    harness,
    close: closeJourneys,
    // #2364: the host resources T3 reports for this machine, as the agent's sampler reads them.
    ...(readHostResources === undefined ? {} : { hostResources: readHostResources }),
    ...(readProviders === undefined ? {} : { providers: readProviders }),
    // #2066: the bridge's watcher on the database's directory and its WAL. A directory that cannot be watched warns once and leaves the slow poll.
    watch: (onChange, onError) => {
      let started = false
      let failed = false
      const stop = watchT3Db(defaultT3DbPath(), onChange, (message) => {
        console.warn(message)
        if (started) onError()
        else failed = true
      })
      started = true
      if (!failed) return stop
      stop()
      return undefined
    },
  }
}

