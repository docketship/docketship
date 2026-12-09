// docketship#4094: a PR's human commit count, read in one single-PR query (`PR_COMMITS_QUERY`) and stored as `OpenPr.humanCommits`.
import { z } from 'zod';
import type { GitHubPort } from '../../ports/index.js';
import type { OpenPr } from './fetch.js';
import { PR_COMMITS_QUERY } from './query.js';

/** docketship#4094: the GitHub login an agent's commits list among their authors (through the `Co-Authored-By` trailer). */
const AGENT_LOGIN = 'claude';

const PrCommitsPageSchema = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: z
        .object({ commits: z.object({ nodes: z.array(z.object({ commit: z.object({ parents: z.object({ totalCount: z.number() }).optional(), authors: z.object({ nodes: z.array(z.object({ user: z.object({ login: z.string() }).nullable() }).nullable()) }) }) })) }) })
        .nullable(),
    }),
  }),
});

/** docketship#4095: true when a commit's `authors` list holds the agent. */
export const isAgentCommit = (authors: ReadonlyArray<{ user: { login: string } | null } | null>): boolean => authors.some((a) => a?.user?.login.toLowerCase() === AGENT_LOGIN);

/** docketship#4095: true for a merge commit. An agent's `git merge` of the base branch carries no agent trailer, so a merge commit is no person's work either way. */
export const isMergeCommit = (parents: { totalCount: number } | undefined): boolean => (parents?.totalCount ?? 1) > 1;

/** The commits of the PR, merge commits aside, whose `authors` list has no agent entry; an author with no GitHub account counts as human. */
export function humanCommitCount(page: unknown): number {
  const commits = PrCommitsPageSchema.parse(page).data.repository.pullRequest?.commits.nodes ?? [];
  return commits.filter((c) => !isMergeCommit(c.commit.parents) && !isAgentCommit(c.commit.authors.nodes)).length;
}

/**
 * docketship#4094: a PR's human commit count, read in one single-PR query only when its head sha differs from the head `prior` counted at (a new PR
 * and a force-push or new commit read; a poll that finds the same head reuses the held count). A failed read leaves the count absent, so the next read
 * and `docketship scorecard backfill` try again.
 */
export async function humanCommitsOf(repo: string, node: { number: number; headRefOid: string }, gh: Pick<GitHubPort, 'run'>, prior: OpenPr | undefined): Promise<Pick<OpenPr, 'humanCommits' | 'humanCommitsSha'>> {
  if (prior?.humanCommits !== undefined && prior.humanCommitsSha === node.headRefOid) return { humanCommits: prior.humanCommits, humanCommitsSha: node.headRefOid };
  const [owner, name] = repo.split('/');
  try {
    const args = ['api', 'graphql', '-f', `query=${PR_COMMITS_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${node.number}`];
    return { humanCommits: humanCommitCount(JSON.parse((await gh.run(args, { repo })).stdout)), humanCommitsSha: node.headRefOid };
  } catch {
    return {};
  }
}
