// #1098: runs one scratch story on a cell of DEFAULT_TABLE: starts a thread on the cell's model, waits for the thread's
// ending, settles it, and reports each step. A failing cell returns its result instead of throwing, so the nightly run
// prints a line for all six cells before it fails.
import { isLiveRun } from '../../src/core/model.js'
import { SETTLE_NOW } from '../../src/core/work.js'
import { DEFAULT_TABLE } from '../../src/model-select/table.js'
import { LANES, CATEGORIES, type SelectedModel } from '../../src/model-select/types.js'
import type { RemoteShellThread, T3Client } from '../../src/t3/client.js'

export interface CellResult {
  cell: string
  model: string
  started: boolean
  reported: boolean
  settled: boolean
  seconds: number
  failure?: string
}

export interface RunCellDeps {
  t3: T3Client
  projectId: string
  newId(): string
  now(): number
  sleep(ms: number): Promise<void>
  timeoutMs: number
  pollMs: number
  /** What T3's detail for the thread holds, appended to a timed-out cell's failure; absent in the in-process test. */
  detail?(threadId: string): Promise<string>
  /** The thread's newest assistant message text from T3's thread detail; the pinned T3's shell row carries none. Absent in the in-process test, which scripts the shell row. */
  assistantText?(threadId: string): Promise<string | null>
}

export const tableCells = (): Array<readonly [string, SelectedModel]> => CATEGORIES.flatMap((tier) => LANES.map((lane) => [`${tier}/${lane}`, DEFAULT_TABLE[tier][lane]] as const))

const BRIEF = `This is a contract probe of the model table, not a story. Do not edit any file and do not run any command.
Reply with one line, exactly:
YOU CAN SETTLE THIS ISSUE NOW.`

const modelOf = (selection: SelectedModel): string => `${selection.instanceId}/${selection.model}`

const LAST_MESSAGE_CHARS = 200

/** What T3 knows of a thread at the timeout, so a cell that never ends names its cause in the nightly log instead of only the timeout. */
function describeThread(thread: RemoteShellThread | undefined): string {
  if (thread === undefined) return 'T3 lists no such thread'
  const parts = [`thread status=${thread.status}`]
  if (thread.pendingRuntimeRequest != null) parts.push(`waiting on ${thread.pendingRuntimeRequest.kind}`)
  const message = thread.latestVisibleMessage
  parts.push(message == null ? 'no visible message' : `last ${message.role} message: ${message.text.replace(/\s+/g, ' ').slice(0, LAST_MESSAGE_CHARS)}`)
  return parts.join(', ')
}

export async function runCell(deps: RunCellDeps, cell: string, selection: SelectedModel): Promise<CellResult> {
  const began = deps.now()
  const result: CellResult = { cell, model: modelOf(selection), started: false, reported: false, settled: false, seconds: 0 }
  const finish = (failure?: string): CellResult => ({ ...result, seconds: Math.round((deps.now() - began) / 1000), ...(failure === undefined ? {} : { failure }) })
  const threadId = deps.newId()
  const threadShell = deps.t3.threadShell
  if (threadShell === undefined) return finish('the T3 client has no threadShell')
  const read = async () => (await threadShell.call(deps.t3)).threads.find((t) => t.id === threadId)
  const until = async (done: () => Promise<boolean>): Promise<boolean> => {
    while (!(await done())) {
      if (deps.now() - began >= deps.timeoutMs) return false
      await deps.sleep(deps.pollMs)
    }
    return true
  }
  try {
    await deps.t3.launchThread({
      commandId: deps.newId(),
      threadId,
      projectId: deps.projectId,
      title: `Model table probe ${cell}`,
      modelSelection: selection,
      runtimeMode: 'approval-required',
      interactionMode: 'default',
      messageId: deps.newId(),
      text: BRIEF,
    })
    result.started = true
    result.reported = await until(async () => {
      const message = (await read())?.latestVisibleMessage
      if (message?.role === 'assistant' && SETTLE_NOW.test(message.text)) return true
      const text = deps.assistantText === undefined ? null : await deps.assistantText(threadId).catch(() => null)
      return text !== null && SETTLE_NOW.test(text)
    })
    if (!result.reported) {
      const detail = deps.detail === undefined ? '' : `; ${await deps.detail(threadId).catch((error: unknown) => `detail read failed: ${String(error)}`)}`
      return finish(`no ending in ${Math.round(deps.timeoutMs / 1000)}s; ${describeThread(await read().catch(() => undefined))}${detail}`)
    }
    // Run 43210420139: a model can print the banner while T3 still holds the run live, and T3 refuses to settle a thread
    // with a live run ("Thread ... is still running. Stop it before settling."). Wait for the run to end, then settle.
    const stopped = await until(async () => {
      const thread = await read()
      return thread === undefined || !isLiveRun(thread.status)
    })
    if (!stopped) return finish(`run still ${(await read().catch(() => undefined))?.status ?? 'live'} ${Math.round(deps.timeoutMs / 1000)}s after the banner; no settle command sent`)
    await deps.t3.settleThread({ commandId: deps.newId(), threadId })
    result.settled = await until(async () => (await read())?.settledAt != null)
    return finish(result.settled ? undefined : 'T3 never stamped settledAt after the settle command')
  } catch (error) {
    return finish(error instanceof Error ? error.message : String(error))
  } finally {
    await deps.t3.deleteThread({ commandId: deps.newId(), threadId }).catch(() => undefined)
  }
}

export function cellLine(result: CellResult): string {
  const yes = (done: boolean): string => (done ? 'yes' : 'no')
  const line = `model-table ${result.cell} ${result.model} started=${yes(result.started)} reported=${yes(result.reported)} settled=${yes(result.settled)} ${result.seconds}s`
  return result.failure === undefined ? line : `${line}: ${result.failure}`
}
