// docketship#820: two labels outlive the state they describe. `needs-decision` stays after the owner answers every `## Parked` bullet (src/launch/autostart.ts
// skips the story for as long as it stays), and `agent-in-progress` stays after a thread dies. The bridge reads the issue graphs and the derived rows, re-reads
// each candidate from GitHub, and removes the label:
//   needs-decision    -> every bullet of a non-empty `## Parked` section has an answer
//   agent-in-progress -> the issue is open, untouched for 24 h, has no open PR, and its row has no live thread
// A story with an open Parked item, a live thread or an open PR keeps its label. The graph can lag GitHub, so the decision is made on the live issue.
import { z } from 'zod'
import type { Row } from '../core/model.js'
import type { GitHubPort } from '../ports/index.js'
import { parkedBullets } from '../core/parked-bullets.js'
import type { Graph, GraphIssue } from '../producer/issue-graph/schema.js'

import { errorMessage } from '../util/errors.js'
const NEEDS_DECISION = 'needs-decision'
const AGENT_IN_PROGRESS = 'agent-in-progress'
/** An `agent-in-progress` issue untouched this long, with no thread and no open PR, has lost its claimant. */
const CLAIM_STALE_MS = 24 * 3_600_000

interface LabelRemoval {
  op: 'remove-label'
  label: string
  reason: string
}

interface LiveIssue {
  open: boolean
  body: string
  labels: string[]
  updatedAt: string
}

const LiveSchema = z.object({ body: z.string().nullable(), state: z.enum(['open', 'closed']), labels: z.array(z.string()), updated_at: z.string() })

async function readLive(gh: Pick<GitHubPort, 'run'>, repo: string, number: number): Promise<LiveIssue> {
  const out = (await gh.run(['api', `repos/${repo}/issues/${number}`, '--jq', '{body,state,labels:[.labels[].name],updated_at}'])).stdout
  const live = LiveSchema.parse(JSON.parse(out))
  return { open: live.state === 'open', body: live.body ?? '', labels: live.labels, updatedAt: live.updated_at }
}

const ANSWERED_HEADING = /^##\s+Answered\b/im

/** True when no `## Parked` bullet is open and the body shows an answer: an answered bullet, or the `## Answered` section the answer brief moves each one to. */
function parkedAnswered(body: string): boolean {
  const bullets = parkedBullets(body) ?? []
  if (bullets.some((b) => !b.answered)) return false
  return bullets.length > 0 || ANSWERED_HEADING.test(body)
}

function answeredRemoval(live: LiveIssue): LabelRemoval | null {
  if (!live.open || !live.labels.includes(NEEDS_DECISION) || !parkedAnswered(live.body)) return null
  return { op: 'remove-label', label: NEEDS_DECISION, reason: 'needs-decision: every ## Parked bullet is answered' }
}

function staleRemoval(live: LiveIssue, now: Date): LabelRemoval | null {
  if (!live.open || !live.labels.includes(AGENT_IN_PROGRESS)) return null
  if (now.getTime() - Date.parse(live.updatedAt) < CLAIM_STALE_MS) return null
  return { op: 'remove-label', label: AGENT_IN_PROGRESS, reason: 'agent-in-progress: no live thread and no open PR for 24 h' }
}

/** A row with a thread, or one whose threads T3 could not be read for, keeps its claim. */
const hasLiveThread = (row: Row | undefined): boolean => row === undefined || row.state.kind === 'busy' || row.state.t3 !== 'ok'

export interface LabelSyncDeps {
  /** The issue graphs the bridge holds, one per tracked repo. */
  graphs: () => ReadonlyArray<Graph>
  /** The rows of the last derive. An issue whose row is not in them yet waits for a later derive. A caller with one lookup per row (the hub's row feed) passes `rowOf` instead and builds no list. */
  rows?: () => readonly Row[]
  /** docketship#2633: the stored row of a subject, or undefined when it has none. Read once per story issue, so no row list is built. Wins over `rows`. */
  rowOf?: (key: string) => Row | undefined
  gh: Pick<GitHubPort, 'run'>
  now: () => Date
  /** Row-log entry for a removal; `subject` is the issue's option id `owner/repo#N`. */
  log: (subject: string, entry: LabelRemoval) => void
  warn?: (message: string) => void
}

export interface LabelSync {
  /** Removes each label in the held graphs that no longer describes its issue. Never throws. */
  reconcile(): Promise<void>
}

export function createLabelSync(deps: LabelSyncDeps): LabelSync {
  const warn = deps.warn ?? ((message: string) => console.warn(message))
  // A label whose live issue disagreed, was removed, or failed to remove waits for the graph to show a newer version of the issue.
  const handled = new Set<string>()
  let running: Promise<void> | null = null
  let again = false

  const wanted = (issue: GraphIssue, row: Row | undefined): string[] => {
    if (issue.state !== 'OPEN') return []
    const out: string[] = []
    if (issue.labels.includes(NEEDS_DECISION) && parkedAnswered(issue.body)) out.push(NEEDS_DECISION)
    if (issue.labels.includes(AGENT_IN_PROGRESS) && !issue.prs.some((pr) => pr.state === 'OPEN') && !hasLiveThread(row)) out.push(AGENT_IN_PROGRESS)
    return out
  }

  const pass = async (): Promise<void> => {
    const byKey = deps.rowOf === undefined ? new Map((deps.rows?.() ?? []).map((row) => [row.key.toLowerCase(), row])) : undefined
    const rowFor = (key: string): Row | undefined => (deps.rowOf !== undefined ? deps.rowOf(key) : byKey?.get(key.toLowerCase()))
    for (const graph of deps.graphs()) {
      for (const issue of graph.issues) {
        const id = `${graph.repo}#${issue.number}`
        const row = rowFor(`story:${id}`)
        const labels = wanted(issue, row)
        if (labels.length === 0) continue
        const keyOf = (label: string): string => `${id.toLowerCase()}@${issue.updatedAt}#${label}`
        const todo = labels.filter((label) => !handled.has(keyOf(label)))
        if (todo.length === 0) continue
        try {
          const live = await readLive(deps.gh, graph.repo, issue.number)
          for (const label of todo) {
            const removal = label === NEEDS_DECISION ? answeredRemoval(live) : staleRemoval(live, deps.now())
            // The 24 h clock moves with `now`, so a claim not yet old enough is looked at again on the next pass.
            if (removal === null) {
              if (label === NEEDS_DECISION) handled.add(keyOf(label))
              continue
            }
            handled.add(keyOf(label))
            await deps.gh.run(['api', `repos/${graph.repo}/issues/${issue.number}/labels/${removal.label}`, '-X', 'DELETE'])
            deps.log(id, removal)
          }
        } catch (error) {
          for (const label of todo) handled.add(keyOf(label))
          warn(`labels not synced on ${id}: ${errorMessage(error)}`)
        }
      }
    }
  }

  return {
    reconcile() {
      // One pass at a time; a call that lands during a pass makes it run once more, so the change it saw is read.
      if (running !== null) {
        again = true
        return running
      }
      running = (async () => {
        try {
          do {
            again = false
            await pass()
          } while (again)
        } catch (error) {
          warn(`label sync failed: ${errorMessage(error)}`)
        } finally {
          running = null
        }
      })()
      return running
    },
  }
}
