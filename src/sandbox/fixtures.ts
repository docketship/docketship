// docketship#947: the data a sandbox serves. One repo (`acme/widgets`) with an epic, a ready story, a story whose thread runs on the fake T3
// ("Beta"), a story with a parked question and a story whose Start waits in the start queue. Nothing here reads the machine's real registry, GitHub or T3.
// docketship#2801: the sandbox hub (`hub.ts`) serves the graph; the fake T3 (`fake-t3.ts`) serves the story-7 thread's shell.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ports } from '../ports/index.js'
import { threadIdFor } from '../core/work.js'
import type { Graph } from '../producer/issue-graph/schema.js'

export const SANDBOX_REPO = 'acme/widgets'
export const SANDBOX_REMOTE_ENV_ID = '11111111-2222-4333-8444-555555555555'
/** docketship#2829: the machine id and the name the page shows for the fake T3 ("Beta"). */
export const SANDBOX_REMOTE_MACHINE = 'beta'
export const SANDBOX_REMOTE_LABEL = 'Beta'
/** The story whose thread the fake T3 reports as running. */
const SANDBOX_REMOTE_STORY = `story:${SANDBOX_REPO}#7`
const SANDBOX_REMOTE_THREAD = threadIdFor(SANDBOX_REMOTE_STORY, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
/** docketship#1635: the story whose Start waits in the start queue, so its row reads `Queued` with Cancel, Move to top and Start now. */
const SANDBOX_QUEUED_STORY = `story:${SANDBOX_REPO}#10`
/** docketship#2801: the subject keys whose Start waits in the start queue, as the sandbox hub's rows read them. */
export const sandboxStartQueue = (): string[] => [SANDBOX_QUEUED_STORY]

const issueUrl = (n: number): string => `https://github.com/${SANDBOX_REPO}/issues/${n}`
/** Fixture issue times are relative to the call, so a row never reads as stale. */
const hoursAgo = (n: number): string => new Date(ports().clock.now() - n * 3_600_000).toISOString()
const DONE_WHEN = '## Done when\n\n- `test:` it works\n'
/** #1570: a story created after `RELATED_REQUIRED_SINCE` reads as a Draft (Define, no Start) without a `## Related` section. */
const STORY_BODY = `${DONE_WHEN}\n## Related\n\n- none found: sandbox fixture\n`

export const sandboxGraph = (repo: string): Graph => ({
  repo,
  defaultBranch: 'develop',
  issues: [
    {
      number: 1, title: 'EPIC: widgets', state: 'OPEN', stateReason: null, body: DONE_WHEN, url: issueUrl(1),
      updatedAt: hoursAgo(2), createdAt: hoursAgo(31), labels: ['epic'], parent: null, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [],
    },
    {
      number: 5, title: 'Story 5: a ready story', state: 'OPEN', stateReason: null, body: STORY_BODY, url: issueUrl(5),
      updatedAt: hoursAgo(2), createdAt: hoursAgo(32), labels: [], parent: { number: 1, state: 'OPEN', labels: ['epic'] }, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [],
    },
    {
      number: 7, title: 'Story 7: a thread running on Beta', state: 'OPEN', stateReason: null, body: STORY_BODY, url: issueUrl(7),
      updatedAt: hoursAgo(2), createdAt: hoursAgo(33), labels: [], parent: { number: 1, state: 'OPEN', labels: ['epic'] }, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [],
    },
    {
      number: 9, title: 'Snooze does nothing on a ready row', state: 'OPEN', stateReason: null, body: STORY_BODY, url: issueUrl(9),
      updatedAt: hoursAgo(2), createdAt: hoursAgo(35), labels: ['defect'], parent: { number: 1, state: 'OPEN', labels: ['epic'] }, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [],
    },
    {
      number: 10, title: 'Story 10: a Start waits in the queue', state: 'OPEN', stateReason: null, body: STORY_BODY, url: issueUrl(10),
      updatedAt: hoursAgo(2), createdAt: hoursAgo(36), labels: [], parent: { number: 1, state: 'OPEN', labels: ['epic'] }, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [],
    },
    {
      number: 8, title: 'Story 8: a question waits on the owner', state: 'OPEN', stateReason: null, body: `${STORY_BODY}\n## Parked\n\n- Which fixture colour should the widget use? Claude recommends blue, because the fixture theme is blue.\n`, url: issueUrl(8),
      updatedAt: hoursAgo(2), createdAt: hoursAgo(34), labels: [], parent: { number: 1, state: 'OPEN', labels: ['epic'] }, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [],
    },
  ],
})

const minutesAgo = (n: number): string => new Date(ports().clock.now() - n * 60_000).toISOString()

/** The body of the fake T3's `GET /api/orchestration/shell`: one running thread for story 7. Dates are relative to the request, so the row stays fresh. */
export function sandboxRemoteShell(): unknown {
  return {
    schemaVersion: 1, snapshotSequence: 10, projects: [], archivedThreads: [],
    threads: [
      {
        id: SANDBOX_REMOTE_THREAD, projectId: 'proj-1', title: 'Story 7', branch: 'story/7-story-7', worktreePath: '/m/w',
        createdAt: minutesAgo(10), updatedAt: minutesAgo(1), archivedAt: null, deletedAt: null, settledAt: null, settledOverride: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: SANDBOX_REMOTE_THREAD },
        pullRequests: [], latestRunId: 'run-1', latestRunRequestedAt: minutesAgo(10), activeRunId: 'run-1', status: 'running',
        pendingRuntimeRequest: null, latestVisibleMessage: { id: 'msg-1', role: 'assistant', text: 'On it.', updatedAt: minutesAgo(1) },
      },
    ],
  }
}

export interface SandboxPaths {
  projectDir: string
  home: string
}

export const sandboxPaths = (stateDir: string): SandboxPaths => ({
  projectDir: join(stateDir, 'widgets'),
  home: join(stateDir, 'home'),
})

/** `git` without the repo-selecting variables a hook or worktree exports, so the fixture repo is the one it acts on. */
const cleanGitEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([key]) => !['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX'].includes(key)))

/** Writes the fixture checkout (a git repo with one commit, so a Start has a base to branch from) and a home directory. */
export function seedSandboxDir(stateDir: string): SandboxPaths {
  const paths = sandboxPaths(stateDir)
  mkdirSync(join(paths.projectDir, 'docs', 'goals'), { recursive: true })
  mkdirSync(paths.home, { recursive: true })
  writeFileSync(join(paths.projectDir, 'docs', 'goals', 'EPICS.md'), '')
  writeFileSync(join(paths.projectDir, 'README.md'), '# sandbox fixture\n')
  // #952: the feature map the repro brief for the fixture defect (#9) reads; its Covers line is what the defect's title matches.
  mkdirSync(join(paths.projectDir, 'verify', 'features'), { recursive: true })
  writeFileSync(join(paths.projectDir, 'verify', 'features', 'triage-rows.md'), '# Triage rows\n\n## Covers\n\n- actions: snooze, close\n')
  const env = { ...cleanGitEnv(ports().env.all()), GIT_AUTHOR_NAME: 'sandbox', GIT_AUTHOR_EMAIL: 'sandbox@example.com', GIT_COMMITTER_NAME: 'sandbox', GIT_COMMITTER_EMAIL: 'sandbox@example.com', HOME: paths.home }
  const git = (...args: string[]): void => void ports().env.runSync('/usr/bin/git', ['-C', paths.projectDir, ...args], { env })
  git('init', '-q', '-b', 'develop')
  git('add', '-A')
  git('commit', '-q', '-m', 'sandbox fixture')
  return paths
}
