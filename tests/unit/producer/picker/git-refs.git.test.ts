// DAEMON-12: readRef must answer what `git rev-parse` answers,
// for loose refs, packed refs, a linked worktree and a project nested in a larger repo, without
// starting a process.

import fs from 'node:fs';
import path from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFirstRef } from '../../../../src/producer/picker/git-refs.js'
import { git } from '../../../helpers/git-fixture.js';
import { realTmpDir } from '../../../helpers/tmp.js';

const readRef = (dir: string, ref: string): string | null => readFirstRef(dir, [ref]);

setFlagsFromString('--expose-gc');
const collect = async (): Promise<void> => {
  const gc = runInNewContext('gc') as () => void;
  for (let i = 0; i < 3; i += 1) {
    gc();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

function repo(): string {
  const dir = realTmpDir('git-refs-');
  git(dir, 'init', '-q', '-b', 'develop');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'a');
  for (const branch of ['story/A-1-one', 'story/A-2-two', 'feature/x']) git(dir, 'branch', branch);
  git(dir, 'checkout', '-q', 'story/A-2-two');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'b\n');
  git(dir, 'commit', '-q', '-am', 'b');
  git(dir, 'checkout', '-q', 'develop');
  return dir;
}

describe('readRef', () => {
  it('match git for loose refs', () => {
    const dir = repo();
    expect(readRef(dir, 'refs/heads/develop')).toBe(git(dir, 'rev-parse', 'refs/heads/develop'));
  });

  it('match git after the refs are packed, and when one packed ref has a newer loose value', () => {
    const dir = repo();
    git(dir, 'pack-refs', '--all');
    expect(readRef(dir, 'refs/heads/story/A-2-two')).toBe(git(dir, 'rev-parse', 'refs/heads/story/A-2-two'));

    git(dir, 'checkout', '-q', 'story/A-1-one');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'c\n');
    git(dir, 'commit', '-q', '-am', 'c');
    git(dir, 'checkout', '-q', 'develop');
    expect(readRef(dir, 'refs/heads/story/A-1-one')).toBe(git(dir, 'rev-parse', 'refs/heads/story/A-1-one'));
  });

  it('read a repo through a linked worktree and through a nested project directory', () => {
    const dir = repo();
    const linked = path.join(dir, '.worktrees', 'wt');
    git(dir, 'worktree', 'add', '-q', '--detach', linked);
    fs.mkdirSync(path.join(dir, 'packages', 'app'), { recursive: true });
    expect(readRef(linked, 'refs/heads/develop')).toBe(git(dir, 'rev-parse', 'refs/heads/develop'));
    expect(readRef(path.join(dir, 'packages', 'app'), 'refs/heads/develop')).toBe(git(dir, 'rev-parse', 'refs/heads/develop'));
  });

  // docketship#2822: the common git dir is memoed per start directory; the ref itself reads from its file on every call.
  it('sees a ref that appears or moves after an earlier read of the same directory', () => {
    const dir = repo();
    expect(readRef(dir, 'refs/remotes/origin/develop')).toBeNull();
    git(dir, 'update-ref', 'refs/remotes/origin/develop', 'refs/heads/develop');
    expect(readRef(dir, 'refs/remotes/origin/develop')).toBe(git(dir, 'rev-parse', 'refs/heads/develop'));
    git(dir, 'update-ref', 'refs/remotes/origin/develop', 'refs/heads/story/A-2-two');
    expect(readRef(dir, 'refs/remotes/origin/develop')).toBe(git(dir, 'rev-parse', 'refs/heads/story/A-2-two'));
  });

  it('walks again when the memoed repo is gone and a new repo sits at the same path', () => {
    const dir = repo();
    expect(readRef(dir, 'refs/heads/develop')).not.toBeNull();
    fs.rmSync(path.join(dir, '.git'), { recursive: true });
    expect(readRef(dir, 'refs/heads/develop')).toBeNull();
    git(dir, 'init', '-q', '-b', 'develop');
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'again');
    expect(readRef(dir, 'refs/heads/develop')).toBe(git(dir, 'rev-parse', 'refs/heads/develop'));
  });

  // docketship#2873: the hub reads each repo's develop ref on every rows stamp and every incremental read. A ref held only in `packed-refs` re-read and re-parsed
  // the whole file on each lookup (about 460 ms of a 15 s hub profile). The parsed file is kept while its inode, size and mtime are the same.
  describe('a ref held only in packed-refs', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });
    const packedReads = (spy: { mock: { calls: unknown[][] } }): number => spy.mock.calls.filter(([file]) => String(file).endsWith('packed-refs')).length;

    it('reads packed-refs once over repeated lookups while the file is unchanged', () => {
      const dir = repo();
      git(dir, 'pack-refs', '--all');
      const want = git(dir, 'rev-parse', 'refs/heads/story/A-2-two');
      const read = vi.spyOn(fs, 'readFileSync');
      for (let i = 0; i < 5; i++) expect(readRef(dir, 'refs/heads/story/A-2-two')).toBe(want);
      expect(packedReads(read)).toBe(1);
    });

    // docketship#2935: the live hub held 1.6 MB for one repo's parsed packed-refs, and its callers ask for a few refs (develop's). The file's refs are not kept; only the answers are.
    it('retains under 1 MB after lookups against a packed-refs file of 40,000 refs', async () => {
      const dir = repo();
      git(dir, 'pack-refs', '--all');
      const file = path.join(dir, '.git', 'packed-refs');
      const sha = git(dir, 'rev-parse', 'refs/heads/develop');
      const filler = Array.from({ length: 40_000 }, (_, i) => `${sha} refs/remotes/origin/story/AGENTS-${i}-some-long-branch-name-slug`).join('\n');
      fs.appendFileSync(file, `${filler}\n`);
      await collect();
      const before = process.memoryUsage().heapUsed;
      expect(readRef(dir, 'refs/remotes/origin/story/AGENTS-39999-some-long-branch-name-slug')).toBe(sha);
      expect(readRef(dir, 'refs/heads/develop')).toBe(sha);
      await collect();
      expect(process.memoryUsage().heapUsed - before).toBeLessThan(1_000_000);
    });

    it('returns the new sha after packed-refs is rewritten', () => {
      const dir = repo();
      git(dir, 'pack-refs', '--all');
      expect(readRef(dir, 'refs/heads/feature/x')).toBe(git(dir, 'rev-parse', 'refs/heads/feature/x'));
      git(dir, 'update-ref', 'refs/heads/feature/x', 'refs/heads/story/A-2-two');
      git(dir, 'pack-refs', '--all');
      expect(fs.existsSync(path.join(dir, '.git', 'refs', 'heads', 'feature', 'x'))).toBe(false);
      expect(readRef(dir, 'refs/heads/feature/x')).toBe(git(dir, 'rev-parse', 'refs/heads/story/A-2-two'));
    });
  });

  it('returns null, meaning "ask git", for a ref that is not there and for a directory outside any repo', () => {
    const dir = repo();
    expect(readRef(dir, 'refs/remotes/origin/develop')).toBeNull();
    const outside = realTmpDir('git-refs-none-');
    expect(readRef(outside, 'refs/heads/develop')).toBeNull();
  });
});

