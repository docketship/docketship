// docketship#3274: the PRs an open story's Run step waits on that the story's own closing list does not hold, and the read that resolves them.
// Pure: fetch.ts batches the request; the hub reads the answer from `Graph.runPrs`.

import { newestRun } from '../../core/run-step.js';
import type { Graph } from './schema.js';

export interface RunPrRef {
  /** Lowercased `owner/repo#N`; the key of `Graph.runPrs`. */
  key: string;
  /** Lowercased `owner/repo` of the step: the repository whose branch the PR merges into. */
  repo: string;
  number: number;
}

/** The key of the PR an `after-merge` step names, in the step's repository. */
export const runPrKey = (repo: string, number: number): string => `${repo.toLowerCase()}#${number}`;

/**
 * The PRs named by open issues' newest `after-merge` Run step that `issue.prs` (the issue's closing PRs, in the issue's own repo) does not list. A PR the issue lists already carries its state, and a `now` step names none.
 * Closed issues are skipped: a closed story shows no card.
 */
export function unresolvedRunPrs(graph: Graph): RunPrRef[] {
  const wanted = new Map<string, RunPrRef>();
  for (const issue of graph.issues) {
    if (issue.state !== 'OPEN') continue;
    const step = newestRun(issue.comments);
    if (step === null || step.when.kind !== 'after-merge') continue;
    const number = step.when.pr;
    if (step.where.repo.toLowerCase() === graph.repo.toLowerCase() && issue.prs.some((p) => p.number === number)) continue;
    const key = runPrKey(step.where.repo, number);
    wanted.set(key, { key, repo: step.where.repo.toLowerCase(), number });
  }
  return [...wanted.values()];
}
