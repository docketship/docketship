// #315 stage 3: the ladder id of an issue (`E1-7`: its epic's prefix and its number), which names the worktree and branch a Start creates
// (`story/E1-7-<title>`, `src/launch/worktree.ts`). It is not in the core's facts: the shell computes it from the issue graph the reader holds, with the
// epic prefixes the repo's develop commit names.
import type { Graph } from '../../../../src/producer/issue-graph/schema.js'

export interface LadderIdsDeps {
  /** The issue graphs the bridge holds now, one per repo. */
  graphs: () => Array<{ repo: string; graph: Graph }>
  /** Epic issue number to prefix, from the repo's docs/goals on develop (`readDevelopEpicPrefixes`); undefined when the repo has none or they cannot be read. */
  known: (repo: string) => ReadonlyMap<number, string> | undefined
}
