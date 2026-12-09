// reqts/adopt-orphan-issues.md: an open issue that no open epic lists, and the pick of the `adopt-orphan` launch rule. Pure.
import { isBug } from './bug-budget.js'
import type { AutomationRecord, IssueFacts, Row, SubjectKey } from './model.js'

/** The first message of the thread that files an orphan with no open GitHub parent under an epic. */
export const ADOPT_ORPHAN_TEXT =
  "This issue belongs to no epic. Add it as a GitHub sub-issue of the open epic in this repo whose goal it serves (a line under an epic's ## Stories does not count), and say which epic and why in one comment on this issue. If no open epic fits, file a proposed epic that would hold it, link the issue under it as a GitHub sub-issue, and stop. Do not change the issue's other labels or start building it."

/** The first message for an orphan GitHub already shows under an open issue with no `epic` label. */
const unlabelledParentText = (parent: string): string =>
  `This issue's GitHub parent is ${parent}, and that parent lacks the \`epic\` label, so docketship counts this issue as in no epic. First read this issue's parent on GitHub: if GitHub names a different one, act on that one, and if it names none, change nothing and say so. Read the parent's labels, its own parent and its comments; if it has an open parent of its own, follow the next sentences for the highest open one. Change nothing if that issue is already labelled \`epic\` or is already a GitHub sub-issue of an open epic (a line under an epic's ## Stories does not count), or if it is a bug or labelled \`standing\` (both stay outside epics). If it is an epic (a goal delivered only through its sub-issues, with no PR of its own), add the \`epic\` label to it. If it is not an epic and already has a parent, which is then a closed one, link nothing and say so. Otherwise add it as a GitHub sub-issue of the open epic in this repo whose goal it serves; if no open epic fits, file a proposed epic and link it under that epic as a GitHub sub-issue. Never remove or replace a parent link. Say what you did and why in one comment on this issue. Do not change this issue's labels or start building it.`

/** The first message of the `adopt-orphan` launch for one pick. */
export const adoptOrphanText = (pick: AdoptOrphanPick): string => (pick.parent === undefined ? ADOPT_ORPHAN_TEXT : unlabelledParentText(pick.parent))

/** The fields of an issue the orphan read uses; an epic's `children` are its GitHub sub-issues (`issueFactsFromGraph`). */
export type OrphanFields = Pick<IssueFacts, 'repo' | 'number' | 'kind' | 'state' | 'labels' | 'children'>
export type OrphanIssue = OrphanFields & Pick<IssueFacts, 'key'>

const refOf = (issue: Pick<IssueFacts, 'repo' | 'number'>): string => `${issue.repo.toLowerCase()}#${issue.number}`

/** True for a label an issue carries to stay outside every epic by design. */
const standing = (labels: readonly string[]): boolean => labels.some((label) => label.toLowerCase() === 'standing')

/**
 * The open issues that are no epic, no bug and not `standing`, and that no open epic lists. A task listed by a listed issue is a member too.
 * An on-hold issue counts: adopting it changes only its link.
 */
export function orphansOf<T extends OrphanFields>(issues: readonly T[]): T[] {
  const byRef = new Map(issues.map((issue) => [refOf(issue), issue]))
  const members = new Set<string>()
  const queue = issues.filter((issue) => issue.kind === 'epic' && issue.state === 'open')
  for (let at = 0; at < queue.length; at += 1) {
    for (const child of queue[at]!.children) {
      const key = child.ref.toLowerCase()
      if (members.has(key)) continue
      members.add(key)
      const listed = byRef.get(key)
      if (listed !== undefined) queue.push(listed)
    }
  }
  return issues.filter((issue) => issue.state === 'open' && issue.kind !== 'epic' && !isBug(issue.labels) && !standing(issue.labels) && !members.has(refOf(issue)))
}

export interface AdoptOrphanPick {
  key: SubjectKey
  /** `owner/repo#N` of the issue's open GitHub parent that lacks the `epic` label; absent when it has none. */
  parent?: string
  /** The topmost issue of the pick's group, which the launch record carries as its `key`; `key` itself for an issue with no parent. */
  group: SubjectKey
}

/**
 * Each issue's open GitHub parent that is no epic, by the issue's ref: a non-epic issue's `children` are the issues whose GitHub parent it is (`issueFactsFromGraph`).
 * The read takes the parent's own record, since a child's stored copy of its parent's labels moves only when the child does.
 */
function unlabelledParents(issues: readonly OrphanFields[]): Map<string, string> {
  const open = issues.filter((issue) => issue.state === 'open' && issue.kind !== 'epic')
  return new Map(open.flatMap((issue) => issue.children.map((child) => [child.ref.toLowerCase(), `${issue.repo}#${issue.number}`] as const)))
}

export interface AdoptOrphanInput {
  issues: readonly OrphanIssue[]
  rows: readonly Row[]
  automation: readonly AutomationRecord[]
  /** True for a row whose launch already waits in the start queue. */
  queued: (key: SubjectKey) => boolean
  /** True when the repo passes the gate autostart uses. */
  gated: (repo: string) => boolean
}

/** The issue, then its parent that is no epic, then that one's, up to the top, open or closed. A cycle ends the chain. */
function chainOf(issue: OrphanIssue, parentOf: ReadonlyMap<string, OrphanIssue>): OrphanIssue[] {
  const chain = new Set<OrphanIssue>()
  for (let at: OrphanIssue | undefined = issue; at !== undefined && !chain.has(at); at = parentOf.get(refOf(at))) chain.add(at)
  return [...chain]
}

/**
 * The issues that share an open parent lacking the `epic` label, keyed by the topmost one their open parents reach, which is a member too (docketship#5067).
 * Their threads would all act on that parent, so they share one launch. An issue under a closed parent, or with no parent, heads its own group.
 */
function parentGroups(issues: readonly OrphanIssue[], parentOf: ReadonlyMap<string, OrphanIssue>): Map<OrphanIssue, OrphanIssue[]> {
  const groups = new Map<OrphanIssue, OrphanIssue[]>()
  for (const issue of issues) {
    const chain = chainOf(issue, parentOf)
    const closed = chain.findIndex((above, at) => at > 0 && above.state !== 'open')
    const root = chain[(closed === -1 ? chain.length : closed) - 1]!
    const held = groups.get(root)
    if (held === undefined) groups.set(root, [issue])
    else held.push(issue)
  }
  return groups
}

/**
 * One pick per group of orphans, among the members whose row can launch: the lowest-numbered one that gets a `parent`, since only that message lets the thread
 * label or link the parent; else the lowest-numbered one, which is then the group's top. A row can launch when it is an idle story row (an on-hold row is idle) in a
 * gated repo. A group with a queued member or an `adopt-orphan` record earns none: one group earns one launch, ever. A record naming any issue above the group
 * covers it too, so closing a parent after its group's launch starts nothing new.
 */
export function pickAdoptOrphans(input: AdoptOrphanInput): AdoptOrphanPick[] {
  const rows = new Map(input.rows.map((row) => [row.key, row]))
  const parents = unlabelledParents(input.issues)
  const orphans = new Set(orphansOf(input.issues))
  const records = input.automation.filter((record) => record.rule === 'adopt-orphan')
  const launched = new Set(records.map((record) => record.threadId))
  const launchedGroups = new Set(records.map((record) => record.key))
  const canLaunch = (issue: OrphanIssue): boolean => {
    const row = rows.get(issue.key)
    return orphans.has(issue) && row !== undefined && row.kind === 'story' && row.state.kind === 'idle' && input.gated(row.repo)
  }
  const parentOf = new Map<string, OrphanIssue>()
  for (const parent of input.issues) {
    if (parent.kind === 'epic') continue
    for (const child of parent.children) parentOf.set(child.ref.toLowerCase(), parent)
  }
  return [...parentGroups(input.issues, parentOf)].flatMap(([root, members]) => {
    if ([...members, ...chainOf(root, parentOf)].some((issue) => launchedGroups.has(issue.key))) return []
    if (members.some((issue) => launched.has(issue.key) || input.queued(issue.key))) return []
    const able = members.filter(canLaunch).sort((a, b) => a.number - b.number)
    const chosen = able.find((issue) => parents.has(refOf(issue))) ?? able[0]
    if (chosen === undefined) return []
    const parent = parents.get(refOf(chosen))
    return [{ key: chosen.key, group: root.key, ...(parent === undefined ? {} : { parent }) }]
  })
}
