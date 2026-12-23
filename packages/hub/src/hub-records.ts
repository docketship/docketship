// docketship#5579: how the hub's records become `hub.sqlite` rows. The mirror's issues and PRs, the agent-reported threads and the ledger's `launch` and `automation` records have one writer,
// the hub store; `hub-mirror-store.ts`, `hub-thread-store.ts` and `hub-ledger-store.ts` build their rows here. Links ride in the same transaction as the item that names them (reqts/hub-event-derive.md, "Storage").
import { subjectOf } from '../../../src/core/work.ts'
import { bodyOfMirrorPr, closingIssuesOfMirrorPr } from '../../../src/github-mirror/adapters/picker.ts'
import { closingIssuesFromBody } from '../../../src/github-mirror/closing-keywords.ts'
import type { MirrorIssue, MirrorPr } from '../../../src/github-mirror/types.ts'
import { SharedAutomationSchema, SharedLaunchSchema } from '../../../src/launch/shared-ledger.ts'
import type { HubEdge, HubItem } from '../../../src/ports/hub-store.ts'
import { hubKey } from '../../../src/ports/hub-store.ts'
import { refsIn } from './github-read/pr-body-refs.ts'

/** The store keeps repos in lowercase, as the state store's keys do, so the allowlist's spelling never splits one repo in two. */
export const storeRepo = (repo: string): string => repo.toLowerCase()

/** The issues `parent` and `blockedBy` name: the parent is in the issue's repo, a blocker in its own repo when it names one. */
const issueEdges = (repo: string, issue: MirrorIssue): HubEdge[] => [
  ...(issue.parent === undefined || issue.parent === null ? [] : [{ kind: 'parent', to: hubKey({ repo, number: issue.parent.number }) }]),
  ...(issue.blockedBy ?? []).map((blocker) => ({ kind: 'blocked-by', to: hubKey({ repo: storeRepo(blocker.repo ?? repo), number: blocker.number }) })),
]

/**
 * The links a PR names. The issues it closes, each in the PR's repo: the list the rows use (`closingIssuesOfMirrorPr`). A full read's list rides in `ext.closingIssues`; a PR that arrived by webhook has none until
 * a full read, so its list is the parse of its body for a PR into the repo's default branch. `defaultBranch` is the repo's, or null when its meta is not known (then a body-only PR links nothing).
 * docketship#3074: a `refs #N` in the PR body is a `refs` edge, so a change to the PR re-derives the story it names. The row reads that PR as the story's open work (`withPrSideClosers`);
 * GitHub's closing list never holds it, so no `closes` edge carries the link.
 */
const prEdges = (repo: string, pr: MirrorPr, defaultBranch: string | null): HubEdge[] => {
  const body = bodyOfMirrorPr({ repo, defaultBranch }, pr)
  // docketship#358: a stacked PR (into a branch that is not the default branch) with `Closes #N` has an empty GitHub closing list, so the story is named by a `refs` edge, as `withPrSideClosers` reads it.
  const stacked = defaultBranch !== null && pr.baseRef !== defaultBranch ? closingIssuesFromBody(body, repo).map((number) => ({ repo, number })) : []
  const refs = new Map([...refsIn(body, repo), ...stacked].map((ref) => [hubKey({ repo: storeRepo(ref.repo), number: ref.number }), ref]))
  return [
    ...closingIssuesOfMirrorPr({ repo, defaultBranch }, pr).map((number): HubEdge => ({ kind: 'closes', to: hubKey({ repo, number }) })),
    ...[...refs.keys()].map((to): HubEdge => ({ kind: 'refs', to })),
  ]
}

export const issueItem = (repo: string, issue: MirrorIssue): HubItem<'issues'> => ({ repo: storeRepo(repo), number: issue.number, data: issue, edges: issueEdges(storeRepo(repo), issue) })
/** `defaultBranch` is the repo's default branch (`MirrorMeta.defaultBranch`). Without it a PR with no complete `ext` gets no `closes` edge. */
export const prItem = (repo: string, pr: MirrorPr, defaultBranch: string | null = null): HubItem<'prs'> => ({ repo: storeRepo(repo), number: pr.number, data: pr, edges: prEdges(storeRepo(repo), pr, defaultBranch) })

/** The records `numbers` names, one per number: the first record with that number. */
export const byNumber = <T extends { number: number }>(records: readonly T[], numbers: readonly number[]): T[] => {
  const first = new Map<number, T>()
  for (const record of records) if (!first.has(record.number)) first.set(record.number, record)
  return [...new Set(numbers)].flatMap((number) => first.get(number) ?? [])
}

/** The ledger record sets the hub store holds. `adopted`, `snooze` and `autostart-launch` stay in the state store. */
export const LEDGER_SETS = ['launch', 'automation'] as const
export type LedgerSet = (typeof LEDGER_SETS)[number]

export const isLedgerSet = (set: string): set is LedgerSet => (LEDGER_SETS as readonly string[]).includes(set)

/** The store's key for a subject: the issue's `repo#number` key, with the kind prefix (`story:`, `epic:`, `pr:`) dropped and the repo in lowercase, as the mirror keys issues and PRs. */
const subjectStoreKey = (subjectKey: string): string => {
  const bare = subjectKey.replace(/^[a-z]+:/, '')
  const hash = bare.lastIndexOf('#')
  return hash < 0 ? bare : `${bare.slice(0, hash).toLowerCase()}${bare.slice(hash)}`
}

/** A record is `ledger` row `<set>:<id>`: `launch:<subject key>` or `automation:<command id>`. */
export const ledgerId = (set: LedgerSet, id: string): string => `${set}:${id}`

/**
 * The SQLite row for one record of a ledger set, or undefined when the record does not parse (the hub's ledger read skips it too). `data` is the record as stored. The columns (thread, subject, rule,
 * status) are what the dirty-set queries read; a change to any of them takes a new seq. A launch record also links its subject (edge kind `launched`, from the record's key to the subject's key).
 */
export function ledgerItem(set: LedgerSet, id: string, value: unknown): HubItem<'ledger'> | undefined {
  if (set === 'launch') {
    const parsed = SharedLaunchSchema.safeParse(value)
    if (!parsed.success) return undefined
    const launch = parsed.data
    const edges: HubEdge[] = [{ kind: 'launched', to: subjectStoreKey(launch.subjectKey) }]
    const status = launch.dismissedAt !== null ? 'dismissed' : launch.errorCode !== null ? 'failed' : 'launched'
    return { id: ledgerId(set, id), threadId: launch.threadId, subject: launch.subjectKey, rule: 'launch', status, data: value, edges }
  }
  const parsed = SharedAutomationSchema.safeParse(value)
  if (!parsed.success) return undefined
  const record = parsed.data
  return { id: ledgerId(set, id), threadId: record.threadId, subject: subjectOf(record.threadId) ?? '', rule: record.rule, status: record.status ?? 'sent', data: value, edges: [] }
}
