// docketship#5027 (reqts/home-hierarchy.md, D11 and D35): which open epics are close to done. Pure: no I/O. Autostart ranks their ready stories first, and
// `GET /api/order/<repo>` lists what each of their open stories waits on; both count through here, so they agree on which epics those are.
import type { Facts, IssueFacts } from './model.js'
import { ownerName } from './owner.js'
import { blockerNote, type BlockerContext } from './story-state.js'

/** An open epic at 80% or more of its stories closed, with at least one story open. Refs are `owner/repo#N`, lowercase. */
interface ClosingEpic {
  epic: string
  /** Stories closed as done. A story closed as not planned counts in neither `done` nor `total`. */
  done: number
  total: number
  /** The stories still open. */
  open: string[]
}

type EpicIssue = Pick<IssueFacts, 'key' | 'repo' | 'number' | 'kind' | 'state' | 'stateReason' | 'labels' | 'children' | 'epic'>

const refOf = (issue: Pick<IssueFacts, 'repo' | 'number'>): string => `${issue.repo}#${issue.number}`.toLowerCase()
const NOT_PLANNED = /not.?planned/i

export function closingEpics(issues: readonly EpicIssue[]): ClosingEpic[] {
  const byRef = new Map(issues.map((issue) => [refOf(issue), issue]))
  const naming = new Map<string, EpicIssue[]>()
  for (const issue of issues) {
    if (issue.kind !== 'story' || issue.epic === null) continue
    const key = issue.epic.toLowerCase()
    const held = naming.get(key)
    if (held === undefined) naming.set(key, [issue])
    else held.push(issue)
  }
  return issues.flatMap((epic): ClosingEpic[] => {
    if (epic.kind !== 'epic' || epic.state !== 'open') return []
    // GitHub's sub-issue list stops at 100 and keeps the state of a story closed long ago; a story the list leaves out names the epic itself.
    const states = new Map(epic.children.map((child) => [child.ref.toLowerCase(), child.state === 'closed']))
    const listedNotPlanned = new Set(epic.children.filter((child) => child.notPlanned === true).map((child) => child.ref.toLowerCase()))
    for (const story of naming.get(epic.key.toLowerCase()) ?? []) if (!states.has(refOf(story))) states.set(refOf(story), story.state === 'closed')
    let done = 0
    const open: string[] = []
    for (const [ref, closed] of states) {
      const story = byRef.get(ref)
      if (story !== undefined && (story.kind === 'epic' || story.labels.includes('standing'))) continue
      if (!closed) open.push(ref)
      // docketship#5050: a held story carries its own close reason; one the mirror dropped has only the sub-issue entry's.
      else if (story === undefined ? !listedNotPlanned.has(ref) : !NOT_PLANNED.test(story.stateReason ?? '')) done += 1
    }
    const total = done + open.length
    // 80% or more, in whole numbers: done / total >= 4 / 5.
    return open.length > 0 && done * 5 >= total * 4 ? [{ epic: refOf(epic), done, total, open }] : []
  })
}

/** What keeps one open story of a closing epic from finishing: a question for the owner, a hold, or its open blockers (refs, lowercase). */
type StoryBlocker = { kind: 'question'; text: string } | { kind: 'hold'; text: string } | { kind: 'blocker'; refs: string[] }

/** `blockerNote` names refs only for a blocked row, and a hold's text names none. */
const NO_REFS: BlockerContext = { repo: '', epics: new Set(), prs: new Set() }

/**
 * The blocker of one open story, or null when nothing holds it. The story's row decides first, as it does for the home's state squares (`facts`, and `needsOwner`
 * for a row in needs-you). With no row, or a row that names nothing, the issue's own question, `on-hold` label and open `blocked_by` links do.
 */
export function storyBlockerOf(
  issue: Pick<IssueFacts, 'labels' | 'parked' | 'questions' | 'blockedBy'> | undefined,
  facts: Facts | null,
  needsOwner: boolean,
): StoryBlocker | null {
  const asked = issue?.parked[0] ?? issue?.questions[0]
  if (needsOwner) return { kind: 'question', text: facts?.kind === 'needs-owner' ? facts.detail : (asked ?? `needs ${ownerName()}`) }
  if (facts?.kind === 'held' || facts?.kind === 'deferred') return { kind: 'hold', text: blockerNote(facts, NO_REFS) ?? 'held' }
  if (facts?.kind === 'blocked') return { kind: 'blocker', refs: facts.refs.map((ref) => ref.toLowerCase()) }
  if (asked !== undefined && issue?.labels.includes('needs-decision') === true) return { kind: 'question', text: asked }
  if (issue?.labels.includes('on-hold') === true) return { kind: 'hold', text: 'held: on-hold label' }
  const links = (issue?.blockedBy ?? []).filter((link) => link.state === 'open').map((link) => link.ref.toLowerCase())
  return links.length > 0 ? { kind: 'blocker', refs: links } : null
}
