// Test fixtures for the core: an open story issue and the `RowSource` shape a launch performer reads.
import type { IssueFacts, Row, SubjectKey } from '../../src/core/model.js'

/** The rows a launch performer reads, over the real core. */
export interface RowSource {
  rows(): readonly Row[]
  row(key: SubjectKey): Row | undefined
  refresh(): Promise<void>
  rederive(options?: { reuseT3?: boolean }): Promise<void>
}

/** An open, ready story issue. `over` replaces any field. */
export function issueFacts(repo: string, number: number, over: Partial<IssueFacts> = {}): IssueFacts {
  return {
    key: `story:${repo}#${number}`, repo, number, kind: 'story', title: `Story ${number}`, url: `https://github.com/${repo}/issues/${number}`, state: 'open', stateReason: null,
    createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-08T00:00:00Z', closedAt: null, labels: [], marker: null, blockedBy: [], markerRefs: [],
    hasDoneWhen: true, lint: [], parked: [], questions: [], reviewItems: [], children: [], epic: null, dataFindings: [], closingPrs: [], ...over,
  }
}

