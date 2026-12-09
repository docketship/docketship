// docketship#5579, #5591: a `MirrorStore` whose issues, PRs, per-repo meta and change log live in the hub's SQLite store and nowhere else. Loads read `hub`, and `saveIssues` and `savePrs` write it, links in the same
// transaction as the item that names them. `saveMeta` and `appendChange` write the `mirror_meta` and `mirror_changes` tables (migration 10). A write that fails throws: the hub store is the only copy.
import type { HubStore } from '../../../src/ports/hub-store.ts'
import { changeOf, issueOf, metaOf, prOf } from '../../../src/github-mirror/state-store-mirror.ts'
import { newestIssueUpdate, type MirrorStore } from '../../../src/github-mirror/store.ts'
import type { MirrorIssue, MirrorMeta, MirrorPr } from '../../../src/github-mirror/types.ts'
import { byNumber, issueItem, prItem, storeRepo } from './hub-records.ts'

/** The change log keeps about this many newest changes, as the state store's log did. */
const MAX_CHANGES = 1000

export function createHubMirrorStore(hub: HubStore, log: (message: string) => void): MirrorStore {
  const skipped = (kind: string, repo: string, number: number): void => log(`hub store: ${kind} ${repo}#${number} skipped: it is not a mirror record`)
  const issues = (repo: string): MirrorIssue[] =>
    hub.listRepo('issues', storeRepo(repo)).flatMap((row) => {
      const issue = issueOf(row.data)
      if (issue === null) skipped('issue', repo, row.number)
      return issue === null ? [] : [issue]
    })
  const prs = (repo: string): MirrorPr[] =>
    hub.listRepo('prs', storeRepo(repo)).flatMap((row) => {
      const pr = prOf(row.data)
      if (pr === null) skipped('PR', repo, row.number)
      return pr === null ? [] : [pr]
    })
  const loadMeta = async (repo: string): Promise<MirrorMeta | null> => {
    const stored = hub.mirror.meta(repo)
    const meta = metaOf(stored)
    if (meta === null && stored !== undefined) log(`hub store: the meta of ${repo} skipped: it is not a mirror record`)
    return meta
  }
  return {
    loadIssues: async (repo) => issues(repo),
    async loadIssue(repo, number) {
      const row = hub.repoItem('issues', storeRepo(repo), number)
      return row === undefined ? null : issueOf(row.data)
    },
    newestIssueUpdate: async (repo, except) => newestIssueUpdate(issues(repo), except),
    async saveIssues(repo, held, changed, removed) {
      hub.transaction((tx) => {
        tx.upsert('issues', byNumber(held, changed).map((issue) => issueItem(repo, issue)))
        tx.remove('issues', removed.map((number) => ({ repo: storeRepo(repo), number })))
      })
    },
    loadPrs: async (repo) => prs(repo),
    async loadPr(repo, number) {
      const row = hub.repoItem('prs', storeRepo(repo), number)
      return row === undefined ? null : prOf(row.data)
    },
    // The lowest number when two PRs share the head: `listRepo` is ascending by number.
    loadPrByHead: async (repo, headSha) => prs(repo).find((pr) => pr.headSha === headSha) ?? null,
    async savePrs(repo, held, changed, removed) {
      // The repo's default branch decides whether a webhook PR's body closes anything.
      const defaultBranch = await loadMeta(repo).then((meta) => meta?.defaultBranch ?? null, () => null)
      hub.transaction((tx) => {
        tx.upsert('prs', byNumber(held, changed).map((pr) => prItem(repo, pr, defaultBranch)))
        tx.remove('prs', removed.map((number) => ({ repo: storeRepo(repo), number })))
      })
    },
    loadMeta,
    async saveMeta(repo, meta) {
      hub.mirror.putMeta(repo, meta)
    },
    async appendChange(change) {
      return String(hub.mirror.appendChange(change, MAX_CHANGES))
    },
    // `waitMs` is ignored: no caller of the hub's mirror waits on the log, and each one reads it again on its next pass.
    async readAfter(cursor) {
      const after = cursor === null ? 0 : Number(cursor)
      if (!Number.isInteger(after) || after < 0) throw new Error(`hub store: "${cursor}" is not a mirror change cursor`)
      return hub.mirror.changesAfter(after).flatMap(({ cursor: next, change }) => {
        const parsed = changeOf(change)
        if (parsed === null) log(`hub store: the mirror change ${next} skipped: it is not a mirror change`)
        return parsed === null ? [] : [{ cursor: String(next), change: parsed }]
      })
    },
  }
}
