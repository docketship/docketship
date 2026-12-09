// docketship#4082 (reqts/merge-pause.md): the merge lane's pause switch. `POST /api/merge-lane:pause` writes a `merge-pause` automation record (subject `lane:<owner/repo>`, or `lane:*` with no repo), `:resume` writes
// `merge-resume`, and `GET /api/merge-lane` folds the records into the switches now in force. State lives in the records, so a hub restart reads the same switches. Nothing here stops a Fix thread,
// a PR opening or a check: the lane (`mergeLane`, src/core/automation.ts) is the only reader.
import { BadRequest, Unavailable } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import { batchSettingsOf, type CandidateContext } from '../../../src/core/batch-lane.ts'
import { laneViews, type LaneView } from '../../../src/core/merge-lane-card.ts'
import { laneSubject, pauseOf, WORKSPACE_LANE, type LanePause } from '../../../src/core/merge-pause.ts'
import type { AutomationRecord, PolicySnapshot, Row } from '../../../src/core/model.ts'
import type { AutomationWriter } from './row-thread-verbs.ts'

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

export interface MergeLaneDeps {
  /** Every automation record the hub holds (the ledger's). */
  records: () => readonly AutomationRecord[]
  /** docketship#4086: the per-repo policy the lanes read (`merge_batch`, `checks.batch`, `merge_freeze`). */
  policy: () => PolicySnapshot
  /** docketship#4086: the PR rows of the hub, for each batch PR's title, link and actions. */
  rows: () => Promise<readonly Row[]>
  /** docketship#4086: the check contexts the batch lane last read on a candidate sha, or undefined when it read none. */
  checks: (batchId: string, candidateSha: string) => readonly CandidateContext[] | undefined
  /** Absent: the verbs answer 503 and the read still folds the records. */
  automation: AutomationWriter | undefined
  now: () => Date
  newId: () => string
}

export interface MergeLaneView {
  /** The workspace switch, or null when the workspace lane is not paused. */
  workspace: LanePause | null
  /** One entry per repo whose own switch is paused, repos sorted. */
  repos: Array<{ repo: string; reason: string; at: string }>
  /** docketship#4086: one lane per repo that batches or holds an open batch: its pause, its batches and each batch PR's actions. */
  lanes: LaneView[]
}

/** The switches in force, folded from the records, and the lanes drawn from them. */
async function mergeLaneView(records: readonly AutomationRecord[], deps: MergeLaneDeps): Promise<MergeLaneView> {
  const subjects = new Set(records.filter((r) => (r.rule === 'merge-pause' || r.rule === 'merge-resume') && r.threadId.startsWith('lane:') && r.threadId !== WORKSPACE_LANE).map((r) => r.threadId))
  const repos = [...subjects].sort().flatMap((subject) => {
    const pause = pauseOf(records, subject)
    return pause === null ? [] : [{ repo: subject.slice('lane:'.length), ...pause }]
  })
  // The PR rows are read only while a batch record exists: a ledger with none has no batch PR to name.
  // It is also read while a repo batches, to count the PRs waiting outside a batch.
  const needRows = records.some((r) => r.rule === 'batch') || Object.values(deps.policy().repos).some((policy) => batchSettingsOf(policy) !== null)
  const rows = needRows ? (await deps.rows()).map((row) => ({ key: row.key, title: row.title, url: row.url, actions: row.presentation.actions, auto: row.state.facts.kind === 'auto' })) : []
  return { workspace: pauseOf(records, WORKSPACE_LANE), repos, lanes: laneViews({ records, policy: deps.policy(), rows, checks: deps.checks, now: deps.now() }) }
}

function repoOf(data: unknown): string | undefined {
  const repo = typeof data === 'object' && data !== null && 'repo' in data ? data.repo : undefined
  if (repo === undefined) return undefined
  if (typeof repo !== 'string' || !REPO.test(repo)) throw new BadRequest('repo must be <owner>/<name>; leave it out to pause every repo')
  return repo
}

export class MergeLaneService {
  constructor(private readonly deps: MergeLaneDeps) {}

  /** `GET /api/merge-lane`. */
  async find(_params: Params): Promise<MergeLaneView> {
    return mergeLaneView(this.deps.records(), this.deps)
  }

  /** `POST /api/merge-lane:pause`. The lane lands nothing in `repo` (every repo when absent) until a resume. */
  async pause(data: unknown, _params: Params): Promise<MergeLaneView> {
    const reason = typeof data === 'object' && data !== null && 'reason' in data ? data.reason : undefined
    if (typeof reason !== 'string' || reason.trim() === '') throw new BadRequest('reason is required: it is the text the PR rows show after `paused:`')
    return this.write('merge-pause', repoOf(data), reason.trim())
  }

  /** `POST /api/merge-lane:resume`. */
  async resume(data: unknown, _params: Params): Promise<MergeLaneView> {
    return this.write('merge-resume', repoOf(data), null)
  }

  private async write(rule: 'merge-pause' | 'merge-resume', repo: string | undefined, value: string | null): Promise<MergeLaneView> {
    const { automation } = this.deps
    if (automation === undefined) throw new Unavailable('This hub has no automation store to write the merge lane switch to')
    const record: AutomationRecord = { threadId: repo === undefined ? WORKSPACE_LANE : laneSubject(repo), rule, key: null, value, at: this.deps.now().toISOString() }
    await automation.record(this.deps.newId(), record)
    // The ledger shows the record on its next poll; the answer folds it in now.
    return mergeLaneView([...this.deps.records(), record], this.deps)
  }
}
