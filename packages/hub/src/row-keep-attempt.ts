// docketship#4103, reqts/parallel-attempts.md, "Keep this one closes the other PRs and settles their threads": `POST /api/rows/{story}:keep-attempt`.
// The kept attempt's PR body gets `Closes #N` (an attempt PR says `Refs #N`, so merging an unkept one cannot close the story). The decision is stored on the kept attempt's launch record
// (`args.attempt.keptAt`), which is what the group reads `kept` from. Every other attempt PR closes, and every other attempt thread settles. No branch and no worktree is deleted: T3's
// storage cleanup owns worktree removal.
// The press is repeatable. A group already kept takes the same press as its Retry: each step reads what is still open (a PR) or live (a thread) and does only that, so a second press with
// nothing left writes nothing. The caller holds the repo's lock (rows-service), which the first send to an agent gives back.
import { BadRequest, Conflict, Forbidden, GeneralError, Unavailable } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import { z } from 'zod'
import { attemptOf } from '../../../src/core/attempt-launch.ts'
import { editBody } from '../../../src/github-writes/body-edit.ts'
import type { ActionOp, LaunchRecord } from '../../../src/core/model.ts'
import { SharedLaunchSchema } from '../../../src/launch/shared-ledger.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import { errorMessage } from '../../../src/util/errors.ts'
import type { PageRow } from '../../../src/core/page-rows-types.ts'
import type { RowRoleGate } from './row-github-verbs.ts'
import type { RowWrites } from './row-writes.ts'
import type { AutomationWriter, RowThreadVerbDeps } from './row-thread-verbs.ts'
import type { ReadTarget } from './github.ts'
import { serviceSchemas } from './schemas.ts'

export interface RowKeepAttemptDeps {
  /** The row as a derive reads it now (`rows.fresh`). */
  fresh(id: string): Promise<PageRow>
  /** The row after the action. */
  get(id: string): Promise<PageRow>
  /** The hub's `gh` login: the PR body write and each close run on it. Absent: the verb answers 503. */
  gh: Pick<GitHubPort, 'run'> | undefined
  threads: Pick<RowThreadVerbDeps['threads'], 'command'>
  /** The ledger's launch records, the hub's own and other bridges'. */
  launches(): readonly LaunchRecord[]
  /** Writes the shared launch record. Absent: the verb answers 503. */
  writes: Pick<RowWrites, 'putLaunch'> | undefined
  /** A `settle-row` record after each settle, as the Settle verb writes, so a bridge's archive reconcile retries an archive the agent could not finish. */
  automation?: AutomationWriter | undefined
  readBack(repo: string, targets: readonly ReadTarget[]): Promise<{ failed: string[] }>
  roleGate?: RowRoleGate | undefined
  newId(): string
  now(): Date
  log?: ((message: string) => void) | undefined
}

const PrReadSchema = z.object({ state: z.string(), body: z.string().nullable() })

const recordId = (params: Params): string => {
  const id: unknown = 'recordId' in params ? params.recordId : undefined
  if (typeof id !== 'string' || id === '') throw new BadRequest('This method needs a row id: POST /api/rows/{id}:keep-attempt')
  return id
}

/** `Refs #N` becomes `Closes #N`; a body with neither gets a closing line; a body that already closes #N is returned unchanged (null). */
export function closingBody(body: string, story: number): string | null {
  const closes = new RegExp(`\\bCloses #${story}\\b`, 'i')
  if (closes.test(body)) return null
  const refs = new RegExp(`\\bRefs #${story}\\b`)
  return refs.test(body) ? body.replace(refs, `Closes #${story}`) : `${body.trimEnd()}\n\nCloses #${story}\n`
}

const prNumberOf = (ref: string): number => Number(ref.slice(ref.lastIndexOf('#') + 1))

export const createKeepAttempt = (deps: RowKeepAttemptDeps) => async (data: unknown, params: Params): Promise<PageRow> => {
  const parsed = serviceSchemas.rows['keep-attempt'].data.safeParse(data)
  if (!parsed.success) throw new BadRequest(parsed.error.issues[0]?.message ?? 'invalid body', { issues: parsed.error.issues })
  if (deps.gh === undefined || deps.writes === undefined) throw new Unavailable('This hub has no GitHub write path configured')
  const { gh, writes } = { gh: deps.gh, writes: deps.writes }
  const key = decodeURIComponent(recordId(params))
  const op: ActionOp = 'keep-attempt'
  const denied = deps.roleGate === undefined ? null : deps.roleGate.refusal !== undefined ? await deps.roleGate.refusal(op) : deps.roleGate.cachedRefusal(op)
  if (denied != null) throw new Forbidden(denied)

  const row = await deps.fresh(encodeURIComponent(key))
  if (row.kind !== 'story') throw new Conflict(`${key} is a ${row.kind} row; only a story has attempts`)
  const attempts = row.attempts
  if (attempts === undefined || attempts.length === 0) throw new Conflict(`${key} has no attempt group`)
  const already = attempts.find((a) => a.kept === true)
  const comparing = row.presentation.section === 'needs-you' && row.presentation.need === 'review'
  const { index } = parsed.data
  if (already !== undefined && index !== undefined && index !== already.index) throw new Conflict(`attempt ${already.index} of ${key} is kept; attempt ${index} cannot be kept too`)
  if (already === undefined) {
    if (!comparing) throw new Conflict(`${key} is not comparing attempts (${row.presentation.label}); nothing was kept`)
    if (index === undefined) throw new BadRequest('keep-attempt needs the attempt index while the group is comparing')
  }
  const keptIndex = already?.index ?? index!
  const kept = attempts.find((a) => a.index === keptIndex)
  if (kept === undefined) throw new Conflict(`${key} has no attempt ${keptIndex}`)
  if (kept.pr === null) throw new Conflict(`attempt ${keptIndex} of ${key} has no open PR; nothing was kept`)
  const keptNumber = prNumberOf(kept.pr)
  const others = attempts.filter((a) => a.index !== keptIndex)
  const touched: ReadTarget[] = []

  // 1. The kept PR's body. A body that fails to write leaves the group comparing: nothing is stored yet.
  try {
    // docketship#432: `editBody` reads the PR body itself, so the Closes line goes into the body as it stands at the write, not as `pr view` read it earlier.
    const edited = await editBody(gh, { repo: row.repo, number: keptNumber, opts: { repo: row.repo }, change: { kind: 'rewrite', apply: (body) => closingBody(body, row.number) } })
    if (edited.wrote) touched.push({ kind: 'pr', number: keptNumber })
  } catch (error) {
    throw new GeneralError(`attempt ${keptIndex}'s PR #${keptNumber} body was not rewritten to close #${row.number}: ${errorMessage(error)}`)
  }

  // 2. The decision, on the kept attempt's launch record. A group already kept has it.
  if (already === undefined) {
    const launch = deps.launches().find((l) => l.threadId === kept.threadId)
    const attempt = launch === undefined ? null : attemptOf(launch)
    if (launch === undefined || attempt === null) throw new Conflict(`attempt ${keptIndex} of ${key} has no launch record naming its group; nothing was kept`)
    const record = SharedLaunchSchema.omit({ owner: true }).safeParse({ ...launch, args: { ...(typeof launch.args === 'object' && launch.args !== null ? launch.args : {}), attempt: { ...attempt, keptAt: deps.now().toISOString() } } })
    if (!record.success) throw new GeneralError(`the launch record of attempt ${keptIndex} was not written: ${record.error.message.slice(0, 200)}`)
    await writes.putLaunch(record.data)
  }

  // 3. Each other attempt PR that is still open closes. The row's PR list can lag a webhook, so each is read first. A close GitHub refuses is collected and thrown after the settles ran.
  const closeFailures: string[] = []
  for (const other of others) {
    if (other.pr === null) continue
    const number = prNumberOf(other.pr)
    try {
      const read = PrReadSchema.parse(JSON.parse((await gh.run(['pr', 'view', String(number), '--repo', row.repo, '--json', 'state,body'], { repo: row.repo })).stdout))
      if (read.state.toUpperCase() !== 'OPEN') continue
      await gh.run(['pr', 'close', String(number), '--repo', row.repo, '--comment', `Closed: attempt ${keptIndex} of ${key.slice(key.lastIndexOf('#'))} was kept (PR #${keptNumber}).`], { repo: row.repo })
      touched.push({ kind: 'pr', number })
    } catch (error) {
      closeFailures.push(`attempt ${other.index}'s PR #${number}: ${errorMessage(error)}`)
    }
  }

  // 4. Each other attempt thread that is still live settles. T3 refuses a thread with an active run: the group stays kept, the row reads "settling attempt N" with a Retry, and the press answers 200.
  for (const other of others) {
    if (other.settled === true) continue
    try {
      await deps.threads.command(other.threadId, 'settle')
      await deps.automation?.record(deps.newId(), { threadId: other.threadId, rule: 'settle-row', key: null, value: null, at: deps.now().toISOString(), status: 'sent' })
    } catch (error) {
      deps.log?.(`keep-attempt: ${key} attempt ${other.index} thread ${other.threadId} was not settled: ${errorMessage(error)}`)
    }
  }

  if (touched.length > 0) {
    try {
      const failed = (await deps.readBack(row.repo, touched)).failed
      for (const line of failed) deps.log?.(`keep-attempt: read-back failed, the mirror may not show the write yet: ${line}`)
    } catch (error) {
      deps.log?.(`keep-attempt: read-back of ${key} failed: ${errorMessage(error)}`)
    }
  }
  if (closeFailures.length > 0) throw new GeneralError(`attempt ${keptIndex} of ${key} is kept, but ${closeFailures.join('; ')}. Press Retry to close them.`)
  return deps.get(encodeURIComponent(key))
}
