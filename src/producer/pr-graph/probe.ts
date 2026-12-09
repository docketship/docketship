// INBOX-1 (#20): conditional REST probes. Port of claude-conductor daemon/src/adapters/pr-probe.ts `conditionalGet`.

import type { GitHubPort } from '../../ports/index.js';
import { parseHttpHead } from '../picker/async-lookups.js';

/** One conditional `gh api -i` request: a 304 against the held ETag is `unchanged`; a 200 is `changed` with the new ETag. */
type ConditionalResult = { kind: 'unchanged'; etag: string } | { kind: 'changed'; etag: string | null };

async function conditionalGet(gh: Pick<GitHubPort, 'run'>, path: string, etag: string | null, repo?: string): Promise<ConditionalResult> {
  const args = ['api', '-i', ...(etag === null ? [] : ['-H', `If-None-Match: ${etag}`]), path];
  try {
    const head = parseHttpHead((await gh.run(args, { repo })).stdout);
    if (head.status !== 200) throw new Error(`gh api ${path}: unexpected status ${head.status ?? 'none'}`);
    return { kind: 'changed', etag: head.etag };
  } catch (err) {
    // `gh` exits 1 on a 304 and prints the status line on stdout.
    const stdout: unknown = typeof err === 'object' && err !== null && 'stdout' in err ? err.stdout : undefined;
    const head = parseHttpHead(stdout);
    if (head.status === 304 && etag !== null) return { kind: 'unchanged', etag: head.etag ?? etag };
    throw err;
  }
}

export interface PullsProbe {
  changed: boolean;
  etag: string | null;
}

/** The newest-updated pull request of a repo. Never rejects: an error reads as changed with a null ETag. */
export async function probePulls(gh: Pick<GitHubPort, 'run'>, repo: string, etag: string | null): Promise<PullsProbe> {
  try {
    const result = await conditionalGet(gh, `repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=1`, etag, repo);
    return { changed: result.kind === 'changed', etag: result.etag };
  } catch {
    return { changed: true, etag: null };
  }
}

export interface CheckEtags {
  runs: string | null;
  statuses: string | null;
}

export interface CheckProbe {
  changed: boolean;
  etags: CheckEtags;
}

async function probeOne(gh: Pick<GitHubPort, 'run'>, path: string, etag: string | null, repo: string): Promise<{ changed: boolean; etag: string | null }> {
  try {
    const result = await conditionalGet(gh, path, etag, repo);
    return { changed: result.kind === 'changed', etag: result.etag };
  } catch {
    return { changed: true, etag: null };
  }
}

/** Check runs and commit statuses of one head (a sha or a branch name). Changed when either endpoint is not a 304. */
export async function probeChecks(gh: Pick<GitHubPort, 'run'>, repo: string, ref: string, held: CheckEtags | undefined): Promise<CheckProbe> {
  const [runs, statuses] = await Promise.all([
    probeOne(gh, `repos/${repo}/commits/${ref}/check-runs?per_page=100`, held?.runs ?? null, repo),
    probeOne(gh, `repos/${repo}/commits/${ref}/status?per_page=100`, held?.statuses ?? null, repo),
  ]);
  return { changed: runs.changed || statuses.changed, etags: { runs: runs.etag, statuses: statuses.etag } };
}
