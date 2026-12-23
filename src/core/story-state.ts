// docketship#2953 (reqts/picker-home-redesign.md, piece 1): the state one square of an epic band shows, the same everywhere on the page.
// docketship#3142: an open story that is neither running nor waiting on the owner reads blocked, in-review or ready, and a blocked row names what holds it.
import type { Facts, IssueFacts } from './model.js'

export type StoryState = 'done' | 'running' | 'needs-you' | 'blocked' | 'in-review' | 'ready'

/**
 * done: the issue is closed. needs-you: the story's row is in needs-you (a thread waiting on the owner is not running). running: a live thread holds a slot.
 * blocked: the row's facts are blocked, held or deferred, so neither the owner nor the loop can start it. in-review: an open PR waits on checks or a merge.
 * ready: everything else, including a story with no row.
 */
export function storyState(issue: Pick<IssueFacts, 'state'>, liveThread: boolean, needsYou: boolean, facts: Pick<Facts, 'kind'> | null): StoryState {
  if (issue.state === 'closed') return 'done'
  if (needsYou) return 'needs-you'
  if (liveThread) return 'running'
  if (facts?.kind === 'blocked' || facts?.kind === 'held' || facts?.kind === 'deferred') return 'blocked'
  return facts?.kind === 'in-review' ? 'in-review' : 'ready'
}

/** The refs (`owner/repo#N`, lowercase) of the epics and the open PRs in `repo`, so a blocker can be named for what it is. */
export interface BlockerContext {
  repo: string
  epics: ReadonlySet<string>
  prs: ReadonlySet<string>
}

/** One blocker as the row names it: `#N` in the story's repo, `epic #N` for an epic, `PR #N` for a PR, and the full `owner/repo#N` for another repo. */
function refLabel(ref: string, ctx: BlockerContext): string {
  const key = ref.toLowerCase()
  const number = key.slice(key.lastIndexOf('#') + 1)
  if (!key.startsWith(`${ctx.repo.toLowerCase()}#`)) return ref
  if (ctx.epics.has(key)) return `epic #${number}`
  return ctx.prs.has(key) ? `PR #${number}` : `#${number}`
}

/** What holds a blocked, held or deferred row, as the text its line shows; null for every other row. */
export function blockerNote(facts: Facts | null, ctx: BlockerContext): string | null {
  if (facts === null) return null
  switch (facts.kind) {
    case 'blocked':
      return `after ${facts.refs.map((ref) => refLabel(ref, ctx)).join(', ')}`
    case 'deferred':
      return `held until ${facts.until}`
    case 'held': {
      const text = facts.why.code === 'marker' || facts.why.code === 'external' ? facts.why.text : facts.why.code === 'data' ? facts.why.finding.text : facts.why.code === 'untrusted-author' ? 'untrusted author' : 'on-hold label'
      return text === '' ? 'held' : `held: ${text}`
    }
    default:
      return null
  }
}

/** docketship#3151: what the launch sources say about a repo, for the reason a ready story has not started. */
export interface ReadyGate {
  /** The repo's effective autostart (`labels`: every one must sit on the story); null when autostart is off for the repo. */
  autostart: { labels: readonly string[] } | null
  /** docketship#3166: the machine's limits hold `autostartPausedAt`. */
  paused: boolean
  /** docketship#3166: the machine's load is above its limit (`EffectiveLimits.loadHold`). */
  loadHold: boolean
  /** docketship#4934: every Claude account is at the weekly launch cap (`EffectiveLimits.usageHold`). */
  usageHold?: boolean
  /** The automation cap (thread cap less the reserve, per-repo `max`) leaves no slot; false while `paused` or `loadHold`, which say why the cap reads 0. */
  slotsFull: boolean
  /** The hourly autostart rates leave no launch. */
  budgetSpent: boolean
  /** PR #4123: the repo's open story PRs and its `autostart.pr_backlog_max`, set only while the count is over the cap (`backlogHeld`), which starts no story in the repo. */
  backlog?: { open: number; max: number }
}

/** The note of a ready story that lacks the `approved` label its repo's policy requires; the nightly review groups these stories into one question. */
export const NOT_APPROVED = 'not approved'

/**
 * docketship#3151: why a ready story has not started, as the text its row shows; null when autostart would start it as soon as a pass runs.
 * The first reason that holds wins: the repo's autostart is off, the story lacks the `approved` label the policy requires, autostart is paused, the machine's load is above its limit, every Claude account is at the weekly launch cap (docketship#4934),
 * the repo's open story PRs are over its backlog cap, no slot is free, the hour's launches are spent.
 */
export function readyNote(labels: readonly string[], gate: ReadyGate): string | null {
  if (gate.autostart === null) return 'autostart off'
  if (gate.autostart.labels.includes('approved') && !labels.includes('approved')) return NOT_APPROVED
  if (gate.paused) return 'autostart paused'
  if (gate.loadHold) return 'load hold'
  if (gate.usageHold === true) return 'usage hold'
  if (gate.backlog !== undefined) return `PR backlog ${gate.backlog.open}/${gate.backlog.max}`
  if (gate.slotsFull) return 'slots full'
  return gate.budgetSpent ? 'hourly budget spent' : null
}
