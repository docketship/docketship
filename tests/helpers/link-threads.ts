// #2066: agent-link thread fixtures and a heap meter for the memory tests.
import v8 from 'node:v8'
import vm from 'node:vm'
import type { AgentLinkThread } from '@docketship/contracts'

export const NOW_ISO = '2026-10-09T12:00:00.000Z'
const DAY = 24 * 60 * 60_000

/** An ISO time `ms` before NOW_ISO. */
const before = (ms: number): string => new Date(Date.parse(NOW_ISO) - ms).toISOString()
export const daysAgo = (days: number): string => before(days * DAY)

export interface ThreadShape {
  updatedAt?: string
  messages?: number
  messageChars?: number
  runStatus?: AgentLinkThread['runs'][number]['status']
  openUserInput?: boolean
  deletedAt?: string | null
}

/** One thread as the agent link carries it; `version` changes the message text so a new version has a new digest. Strings are flat, as a JSON read gives them. */
export function linkThread(index: number, version = 0, shape: ThreadShape = {}): AgentLinkThread {
  const { updatedAt = before(60_000 * (index % 1000)), messages = 6, messageChars = 300, runStatus = 'completed', openUserInput = false, deletedAt = null } = shape
  const body = `thread ${index} version ${version} `.padEnd(messageChars, 'lorem ipsum dolor ')
  const thread: AgentLinkThread = {
    threadId: `thr-${index}`,
    title: `Thread ${index} title`,
    projectId: 'proj-1',
    createdAt: daysAgo(30),
    updatedAt,
    settledAt: null,
    archivedAt: null,
    deletedAt,
    branch: `story/${index}`,
    worktreePath: `/Users/x/.t3/worktrees/p/t3-${index}`,
    parentThreadId: null,
    runs: [{ status: runStatus, ordinal: 1, requestedAt: updatedAt, runId: `run-${index}` }],
    messages: Array.from({ length: messages }, (_, k) => ({ id: `m-${index}-${k}`, role: k % 2 === 0 ? ('user' as const) : ('assistant' as const), createdAt: updatedAt, text: `${k} ${body}`, streaming: false, createdBy: null })),
    openUserInput: openUserInput ? { text: 'question', askedAt: updatedAt } : null,
    subagents: [],
    scheduledTasks: [],
    modelSelection: null,
  }
  return JSON.parse(JSON.stringify(thread)) as AgentLinkThread
}

let collect: (() => void) | undefined
/** Heap in bytes after two full collections. Needs no `--expose-gc` flag: the flag is set at run time. */
export function heapAfterGc(): number {
  if (collect === undefined) {
    v8.setFlagsFromString('--expose-gc')
    collect = vm.runInNewContext('gc') as () => void
  }
  collect()
  collect()
  return process.memoryUsage().heapUsed
}

/** docketship#4851: the V8 spaces that hold compiled code and its metadata. */
const CODE_SPACES = /^(shared_)?(code|trusted)_/

/**
 * `heapAfterGc` without the compiled-code spaces: the bytes JavaScript values hold. V8 compiles a function when it gets to it, and on a loaded machine that can fall inside a
 * measured window. Use it for a limit close enough that a few hundred KB of compiled code could cross it.
 */
export function dataHeapAfterGc(): number {
  heapAfterGc()
  return v8.getHeapSpaceStatistics().reduce((bytes, space) => (CODE_SPACES.test(space.space_name) ? bytes : bytes + space.space_used_size), 0)
}

export const mb = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MB`
