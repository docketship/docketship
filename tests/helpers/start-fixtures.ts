import { fileURLToPath } from 'node:url'
import type { Config } from '../../src/config/config.js'
import type { ActionTarget as WorkOption } from '../../packages/hub/src/rows/action-target.js'
import { createLedger } from '../../src/launch/ledger.js'
import { openSnapshotStore } from '../../src/producer/runtime/storage.js'
import { createAnswerer, createReviewer, createStarter, createUnblocker } from '../../src/launch/runners.js'
import { createDefaultLauncher } from '../../src/launch/default-launcher.js'
import type { T3Client, T3Shell } from '../../src/t3/client.js'
import type { LaunchThreadInput } from '../../src/t3/rpc.js'
import type { GitRunner } from '../../src/launch/worktree.js'
import { fakeT3 } from './fakes/t3.js'
import { testConfig } from './config.js'

export const EXAMPLE_CONFIG_PATH = fileURLToPath(new URL('../../config.example.json', import.meta.url))

export const ROOT = '/Users/owner/Sites/example-org/example-app'
export const option: WorkOption = {
  id: 'prediction:EP:EP-1',
  project: ROOT,
  rung: 'story',
  parentId: 'prediction:EP',
  title: 'Login retry',
  url: 'https://github.com/example-org/example-app/issues/1',
  status: 'ready',
  goal: 'EP-1 is done',
  blockedBy: [],
}
export const sonnet = { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'full-access', interactionMode: 'default' } as const
export const config = testConfig({
  t3Url: 'http://127.0.0.1:3773',
  port: 8974,
  default: sonnet,
  projects: { [`${ROOT}/`]: { ...sonnet, interactionMode: 'plan' } },
  workGraph: false,
})
export const shell: T3Shell = { projects: [{ id: 'proj-1', workspaceRoot: ROOT }], threads: [] }

/** The fake T3 of tests/helpers/fakes with this file's one project, listing every launched thread as the real T3 does (issue #59). */
export const t3Of = (over: Partial<T3Client> = {}) => fakeT3({ projects: shell.projects, lists: true, ...over })

export function fakeGit(): GitRunner {
  return {
    runSync() { throw new Error('this fake scripts run() only') },
    async run(args) {
      const key = args[0]
      if (key === 'worktree' && args[1] === 'list') return { stdout: '', stderr: '' }
      if (key === 'show-ref') throw new Error('git show-ref failed')
      if (key === 'symbolic-ref') throw new Error('git symbolic-ref failed')
      if (key === 'rev-parse') return { stdout: 'main\n', stderr: '' }
      return { stdout: '', stderr: '' }
    },
  }
}

export function starter(t3: T3Client, git: GitRunner = fakeGit()) {
  let n = 0
  return createStarter({ t3, config, git, newId: () => `id-${++n}`, now: () => '2026-09-24T12:00:00.000Z', sleep: async () => undefined, timing: () => undefined }, 'story')
}

export const LAUNCH_NOW = '2026-09-24T12:00:00.000Z'

/** A Start whose launcher writes to a ledger the test can read, and whose `launch-timing` lines land in `timing`. */
export function startWithLedger(t3: T3Client, git: GitRunner = fakeGit(), cfg: Config = config) {
  let n = 0
  const newId = () => `id-${++n}`
  const ledger = createLedger(openSnapshotStore(':memory:'))
  const launcher = createDefaultLauncher({ t3, now: () => LAUNCH_NOW, newId, ledger })
  const timing: string[] = []
  const run = createStarter({ t3, config: cfg, git, newId, now: () => LAUNCH_NOW, sleep: async () => undefined, launcher, timing: (line) => timing.push(line) }, 'story')
  return { run, ledger, timing }
}

/** The first input the fake T3 received; its `threadId` is the id docketship assigned before the call. */
export function firstLaunch(launched: LaunchThreadInput[]): LaunchThreadInput {
  const [launch] = launched
  if (launch === undefined) throw new Error('no thread launched')
  return launch
}

/** The subject key a `dk.<base64url subject>.<uuid>` thread id names. */
export function subjectInId(threadId: string): string {
  return Buffer.from(threadId.split('.')[1] ?? '', 'base64url').toString('utf8')
}

export function reviewer(t3: T3Client, git: GitRunner = fakeGit()) {
  let n = 0
  return createReviewer({ t3, config, git, newId: () => `id-${++n}`, now: () => '2026-10-01T12:00:00.000Z', sleep: async () => undefined, timing: () => undefined }, 'review')
}

export function unblocker(t3: T3Client, git: GitRunner = fakeGit()) {
  let n = 0
  return createUnblocker({ t3, config, git, newId: () => `id-${++n}`, now: () => '2026-10-06T12:00:00.000Z', sleep: async () => undefined, timing: () => undefined }, 'unblock')
}

export function answerer(t3: T3Client, git: GitRunner = fakeGit()) {
  let n = 0
  return createAnswerer({ t3, config, git, newId: () => `id-${++n}`, now: () => '2026-09-24T12:00:00.000Z', sleep: async () => undefined, timing: () => undefined }, 'answer')
}

// SPEND-8: a Start with no router configured still names its runner.
export const NO_ROUTER = { runner: 'local', reason: 'no router configured' } as const
// #96: with no policy wired, a Start reports the config default as its model.
export const CONFIG_MODEL = { ...sonnet.modelSelection, source: 'config' } as const

export const TRIAGE_INSTRUCTION =
  "Before anything else, classify this change as Trivial, Standard, or Complex, and write `Triage: <size>` into the story's record under `## RESUME`."

export const issueOption: WorkOption = { ...option, goal: null, url: 'https://github.com/example-org/example-app/issues/42' }
export const blockedOption: WorkOption = {
  ...issueOption,
  status: 'blocked',
  blockedReason: 'after: EP-2 (needs the retry budget)',
}
