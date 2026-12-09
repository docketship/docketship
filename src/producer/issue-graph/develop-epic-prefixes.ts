// #443: the epic prefixes a Start names its worktree by (`story/WID-7-...`), read from the docs/goals committed on the repo's develop, not from the
// project's working tree, which sits on whatever branch the owner has checked out. One source: the develop commit, read through git.
import { nodeGitRunner, type GitRunner } from '../common/git.js';
import { readFirstRef, type RefFileReader } from '../picker/git-refs.js';
import { epicPrefixesFrom } from './ladder-id.js';

const DEVELOP_REFS = ['refs/remotes/origin/develop', 'refs/heads/develop'] as const;
const GOALS = 'docs/goals';

/** Per project, repo and develop commit: the answer for a commit never changes, and a Start reads it on every row derive. */
const cache = new Map<string, Map<number, string>>();

/**
 * Epic issue number -> prefix from `docs/goals` at the develop commit of the repo holding `dir`: `origin/develop`, else local `develop`.
 * Undefined when the repo has no develop commit to read. Empty when that commit has no docs/goals/EPICS.md tracking `repo` on github.
 * Throws when git cannot read the commit.
 */
export function readDevelopEpicPrefixes(dir: string, repo: string, git: GitRunner = nodeGitRunner(), readRefFile?: RefFileReader): Map<number, string> | undefined {
  const sha = readFirstRef(dir, DEVELOP_REFS, readRefFile);
  if (sha === null) return undefined;
  const key = `${dir}\0${repo}\0${sha}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const read = (path: string): string | null => {
    try {
      return git.runSync(['show', `${sha}:${path}`], dir).stdout;
    } catch {
      return null; // the commit has no such file
    }
  };
  const listing = (() => {
    try {
      return git.runSync(['ls-tree', '--name-only', sha, `${GOALS}/`], dir).stdout;
    } catch {
      return '';
    }
  })();
  const epicFiles = listing.split('\n').filter((name) => /\/epic-.+\.md$/.test(name));
  const prefixes = epicPrefixesFrom(read(`${GOALS}/EPICS.md`), epicFiles.flatMap((name) => read(name) ?? []), repo);
  cache.set(key, prefixes);
  return prefixes;
}
