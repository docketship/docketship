// #1133: the memory adapter. Tests and small tools get a complete mirror without a sqlite file; the core sees only
// `MirrorStore`.
import type { MirrorChange, MirrorIssue, MirrorMeta, MirrorPr } from '../../src/github-mirror/types.js'
import { newestIssueUpdate, type MirrorStore } from '../../src/github-mirror/store.js'

interface RepoState {
  issues: Map<number, MirrorIssue>
  prs: Map<number, MirrorPr>
  meta: MirrorMeta | null
}

export function createMemoryMirrorStore(): MirrorStore {
  const repos = new Map<string, RepoState>()
  const changes: Array<{ cursor: string; change: MirrorChange }> = []
  let seq = 0
  const key = (repo: string): string => repo.toLowerCase()
  const stateOf = (repo: string): RepoState => {
    const name = key(repo)
    let state = repos.get(name)
    if (state === undefined) {
      state = { issues: new Map(), prs: new Map(), meta: null }
      repos.set(name, state)
    }
    return state
  }
  return {
    async loadIssues(repo) {
      return [...stateOf(repo).issues.values()].sort((a, b) => a.number - b.number)
    },
    async loadIssue(repo, number) {
      return stateOf(repo).issues.get(number) ?? null
    },
    async newestIssueUpdate(repo, except) {
      return newestIssueUpdate([...stateOf(repo).issues.values()], except)
    },
    async saveIssues(repo, issues, changed, removed) {
      const state = stateOf(repo)
      for (const number of changed) {
        const issue = issues.find((candidate) => candidate.number === number)
        if (issue !== undefined) state.issues.set(number, issue)
      }
      for (const number of removed) state.issues.delete(number)
    },
    async loadPrs(repo) {
      return [...stateOf(repo).prs.values()].sort((a, b) => a.number - b.number)
    },
    async loadPr(repo, number) {
      return stateOf(repo).prs.get(number) ?? null
    },
    async loadPrByHead(repo, headSha) {
      return [...stateOf(repo).prs.values()].sort((a, b) => a.number - b.number).find((pr) => pr.headSha === headSha) ?? null
    },
    async savePrs(repo, prs, changed, removed) {
      const state = stateOf(repo)
      for (const number of changed) {
        const pr = prs.find((candidate) => candidate.number === number)
        if (pr !== undefined) state.prs.set(number, pr)
      }
      for (const number of removed) state.prs.delete(number)
    },
    async loadMeta(repo) {
      return stateOf(repo).meta
    },
    async saveMeta(repo, meta) {
      stateOf(repo).meta = meta
    },
    async appendChange(change) {
      seq += 1
      const cursor = String(seq)
      changes.push({ cursor, change })
      return cursor
    },
    async readAfter(cursor) {
      const after = cursor === null ? -1 : Number(cursor)
      return changes.filter((entry) => Number(entry.cursor) > after)
    },
  }
}