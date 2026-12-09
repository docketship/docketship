// The shapes of a tracker's issues and the tracker line (`github <owner>/<repo>` or `linear <TEAM> [<owner>/<repo>]`).

/** `owner/repo` from an EPICS.md `tracker: github owner/repo` value, else `null`. */
export function parseGithubRepo(tracker: string | null): string | null {
  if (!tracker || !tracker.startsWith('github ')) return null;
  const repo = tracker.slice('github '.length).trim();
  return repo === '' ? null : repo;
}

/** An `owner/repo` GitHub name: one slash, no empty side, no whitespace. */
export const isRepoName = (name: string): boolean => /^[^/\s]+\/[^/\s]+$/.test(name);

/**
 * A tracker line with its kind: `github <owner>/<repo>` (read by `parseGithubRepo`) or `linear <TEAM> [<owner>/<repo>]`, else `null`.
 * The optional second word of a Linear line names the code repo the team's issues belong to (docketship#4199); a Linear issue has no repository of its own.
 * A second word that is not `owner/repo`, or a third word, makes the line no tracker, so a typo fails loud rather than mapping to a path no GitHub repo has.
 * docketship#4091. @public No product caller yet: the hub still reads GitHub trackers alone (reqts/policy-guards.md, "Tracker port").
 */
export function parseTracker(tracker: string | null): { kind: 'github' | 'linear'; id: string; repo?: string } | null {
  const repo = parseGithubRepo(tracker);
  if (repo !== null) return { kind: 'github', id: repo };
  const words = tracker?.startsWith('linear ') ? tracker.slice('linear '.length).trim().split(/\s+/) : [''];
  const [team = '', code, ...extra] = words;
  if (team === '' || extra.length > 0) return null;
  if (code === undefined) return { kind: 'linear', id: team };
  return isRepoName(code) ? { kind: 'linear', id: team, repo: code } : null;
}
