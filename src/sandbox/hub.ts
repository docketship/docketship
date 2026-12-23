// docketship#2801: the sandbox's hub. `sandbox up` starts it in place of the bridge: the hub serves the picker page and `/api` over the fixture issue graph, so `drive` and `journey:` runs
// read a page without a bridge. The parent starts this process with HOME set to a directory inside the sandbox, so a default that resolves under `~` lands there too.
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ports } from '../ports/index.js'
import { createViewOps } from '../templates/view-ops.js'
import { writeJson } from '../state/json-file.js'
import { ThreadSchema, type AgentLinkThread } from '@docketship/contracts'
import { SANDBOX_IDLE_ENV, sandboxIdleMs, startSandboxWatchdog, type SandboxWatchdog } from './watchdog.js'
import { SANDBOX_REMOTE_ENV_ID, SANDBOX_REMOTE_LABEL, SANDBOX_REMOTE_MACHINE, SANDBOX_REPO, sandboxGraph, sandboxPaths, sandboxStartQueue } from './fixtures.js'

const PROBE_TIMEOUT_MS = 800

interface ShellThread {
  id: string
  projectId: string
  title: string
  branch: string | null
  worktreePath: string | null
  createdAt: string
  updatedAt: string
  latestRunId: string | null
  latestRunRequestedAt: string | null
  status: string
  latestVisibleMessage: { id: string; role: string; text: string; updatedAt: string } | null
}

/** One thread of the fake T3's shell as the agent link carries it: the thread the fixture says is running. */
function linkThreadOf(thread: ShellThread): AgentLinkThread {
  const message = thread.latestVisibleMessage
  return ThreadSchema.parse({
    threadId: thread.id, title: thread.title, projectId: thread.projectId, createdAt: thread.createdAt, updatedAt: thread.updatedAt, settledAt: null, archivedAt: null, deletedAt: null,
    branch: thread.branch, worktreePath: thread.worktreePath, parentThreadId: null,
    runs: thread.latestRunId === null ? [] : [{ status: thread.status, ordinal: 1, requestedAt: thread.latestRunRequestedAt ?? thread.createdAt, runId: thread.latestRunId }],
    messages: message === null || (message.role !== 'user' && message.role !== 'assistant' && message.role !== 'system') ? [] : [{ id: message.id, role: message.role, createdAt: message.updatedAt, text: message.text, streaming: false, createdBy: null }],
    openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null, lastVisitedAt: null, relationshipToParent: null, pullRequests: [], pendingRequest: false,
  })
}

/** `docketship sandbox run-hub --dir <stateDir>`: the child process `sandbox up` spawns. It writes `hub.ready` (pid, url, port, token) and stays alive on its listener until SIGTERM or SIGINT. */
export async function runSandboxHubMain(args: string[], { pageScriptPath, pageStylePath }: { pageScriptPath: string; pageStylePath: string }): Promise<void> {
  const flag = (name: string): string | undefined => (args.indexOf(name) === -1 ? undefined : args[args.indexOf(name) + 1])
  const dir = flag('--dir')
  const t3Port = flag('--t3-port')
  if (dir === undefined || t3Port === undefined) throw new Error('usage: sandbox run-hub --dir <stateDir> --t3-port <n>')
  const t3Url = `http://127.0.0.1:${t3Port}`
  const get = (path: string): Promise<Response> => ports().env.fetch(`${t3Url}${path}`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
  const paths = sandboxPaths(dir)
  const tmpRoot = join(dir, 'hub')
  mkdirSync(tmpRoot, { recursive: true })
  // Loaded here, not at the top: the hub's sandbox imports node:sqlite, which prints an ExperimentalWarning on every command that loads it (#2324).
  const { startHubSandbox } = await import('../../packages/hub/src/sandbox.ts')
  // docketship#362: the watchdog starts after the hub is ready; a request that arrives before it exists is the readiness wait of `sandbox up`, which needs no idle clock.
  let watchdog: SandboxWatchdog | undefined
  const hub = await startHubSandbox({
    onRequest: () => watchdog?.touch(),
    tmpRoot,
    token: randomUUID(),
    now: () => new Date(ports().clock.now()),
    newId: randomUUID,
    log: () => undefined,
    picker: {
      page: { script: () => readFile(pageScriptPath, 'utf8'), style: () => readFile(pageStylePath, 'utf8'), buildId: 'sandbox' },
      graph: sandboxGraph(SANDBOX_REPO),
      startQueue: sandboxStartQueue(),
      projects: [{ dir: paths.projectDir, repo: SANDBOX_REPO }],
      views: createViewOps({ localConfigPath: join(dir, 'local.json') }),
      // docketship#2829: the fake T3 is the hub's second machine. Its `/health` decides whether that machine's agent is connected, and its shell lists the story-7 thread.
      remote: {
        machineId: SANDBOX_REMOTE_MACHINE,
        label: SANDBOX_REMOTE_LABEL,
        environmentId: SANDBOX_REMOTE_ENV_ID,
        alive: async () => (await get('/health')).ok,
        threads: async () => ((await (await get('/api/orchestration/shell')).json()) as { threads: ShellThread[] }).threads.map(linkThreadOf),
      },
    },
  })
  writeJson(join(dir, 'hub.ready'), { pid: process.pid, url: hub.url, port: Number(new URL(hub.url).port), token: hub.token })
  const exit = (): never => process.exit(0)
  const shutdown = (): void => void hub.stop().then(exit, exit)
  watchdog = startSandboxWatchdog({ dir, idleMs: sandboxIdleMs(ports().env.get(SANDBOX_IDLE_ENV)), onExpire: shutdown })
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, shutdown)
}
