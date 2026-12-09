// #1133: the mirror's storage contract. The core depends on this interface only; a sqlite adapter, a memory adapter or
// another tool's database implements it without the core knowing which. Values are mirror-native (types.ts).
import type { MirrorChange, MirrorIssue, MirrorMeta, MirrorPr } from './types.js'

export interface MirrorStore {
  /** Every issue the mirror holds for `repo`; empty when it holds none. */
  loadIssues(repo: string): Promise<MirrorIssue[]>
  /** One issue, or null when the mirror does not hold it. */
  loadIssue(repo: string, number: number): Promise<MirrorIssue | null>
  /**
   * docketship#5291: the newest `updatedAt` among the issues the mirror holds for `repo`, leaving out the numbers in `except`; undefined when it holds no such issue or none with a valid time.
   * An adapter answers it without reading every record when it can; the answer equals `newestIssueUpdate(await loadIssues(repo), except)`.
   */
  newestIssueUpdate(repo: string, except: ReadonlySet<number>): Promise<string | undefined>
  /** Writes the issues named by `changed` and deletes `removed`, leaving every other issue alone. */
  saveIssues(repo: string, issues: readonly MirrorIssue[], changed: readonly number[], removed: readonly number[]): Promise<void>
  /** Every open PR the mirror holds for `repo`. */
  loadPrs(repo: string): Promise<MirrorPr[]>
  /** One PR, or null when the mirror does not hold it. */
  loadPr(repo: string, number: number): Promise<MirrorPr | null>
  /** The PR whose head is `headSha` (the lowest number when two share it), or null when the mirror holds none. */
  loadPrByHead(repo: string, headSha: string): Promise<MirrorPr | null>
  savePrs(repo: string, prs: readonly MirrorPr[], changed: readonly number[], removed: readonly number[]): Promise<void>
  loadMeta(repo: string): Promise<MirrorMeta | null>
  saveMeta(repo: string, meta: MirrorMeta): Promise<void>
  /** Appends one change and returns its opaque cursor, so a consumer can resume after it. */
  appendChange(change: MirrorChange): Promise<string>
  /** The changes after `cursor`, oldest first; `waitMs` blocks for one when the store supports it. */
  readAfter(cursor: string | null, options?: { waitMs?: number }): Promise<Array<{ cursor: string; change: MirrorChange }>>
}
/** docketship#5291: the newest valid `updatedAt` among `issues` whose number is not in `except`; undefined when there is none. */
export function newestIssueUpdate(issues: readonly Pick<MirrorIssue, 'number' | 'updatedAt'>[], except: ReadonlySet<number>): string | undefined {
  let newest: string | undefined
  for (const { number, updatedAt } of issues) if (!except.has(number) && !Number.isNaN(Date.parse(updatedAt)) && (newest === undefined || Date.parse(updatedAt) > Date.parse(newest))) newest = updatedAt
  return newest
}
