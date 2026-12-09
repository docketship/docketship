import { chmodSync, writeFileSync } from 'node:fs'
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { GitCommandError, nodeGitRunner } from '../../../../src/producer/common/git.js';
import { git as fixtureGit } from '../../../helpers/git-fixture.js';
import { tmpDir } from '../../../helpers/tmp.js';

describe('nodeGitRunner', () => {
  it('runs the real git binary async and sync', async () => {
    const git = nodeGitRunner();

    expect((await git.run(['--version'], process.cwd())).stdout).toMatch(/^git version /);
    expect(git.runSync(['--version'], process.cwd()).stdout).toMatch(/^git version /);
  });

  it('throws a GitCommandError naming the command when git exits non-zero', async () => {
    const git = nodeGitRunner();

    await expect(git.run(['no-such-subcommand'], process.cwd())).rejects.toBeInstanceOf(GitCommandError);
    expect(() => git.runSync(['no-such-subcommand'], process.cwd())).toThrow(/git no-such-subcommand failed/);
  });
});

describe('GitCommandError exit status and stdout', () => {
  it('nodeGitRunner carries git exit status and stdout, for runSync and run', async () => {
    const repo = tmpDir('git-exit-');
    fixtureGit(repo, 'init', '-q');
    const git = nodeGitRunner();
    const none = ['check-ignore', '--stdin', '-z'];

    const sync = (() => {
      try {
        git.runSync(none, repo, { input: 'a.txt\0' });
      } catch (e: unknown) {
        return e;
      }
      return undefined;
    })();
    const rejected = await git.run(['rev-parse', '--verify', 'nope'], repo).catch((e: unknown) => e);

    expect(sync).toMatchObject({ code: 1, stdout: '' });
    expect(rejected).toMatchObject({ code: 128 });
  });

  it('leaves code undefined when git never ran to an exit status (a timeout)', () => {
    const bin = tmpDir('git-slow-');
    const originalPath = process.env.PATH;
    try {
      writeFileSync(path.join(bin, 'git'), '#!/bin/sh\nsleep 5\n');
      chmodSync(path.join(bin, 'git'), 0o755);
      process.env.PATH = `${bin}:${originalPath}`;
      let caught: unknown;
      try {
        nodeGitRunner().runSync(['status'], bin, { timeoutMs: 100 });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(GitCommandError);
      expect((caught as GitCommandError).code).toBeUndefined();
      expect((caught as GitCommandError).timedOut).toBe(true);
    } finally {
      process.env.PATH = originalPath;
    }
  });
});

describe('GitRunOptions.input', () => {
  it('nodeGitRunner feeds input to git on stdin, for runSync and run', async () => {
    const repo = tmpDir('git-input-');
    fixtureGit(repo, 'init', '-q');
    writeFileSync(path.join(repo, '.gitignore'), 'ignored.txt\n');
    const git = nodeGitRunner();
    const input = 'ignored.txt\0kept.txt\0';

    expect(git.runSync(['check-ignore', '--stdin', '-z'], repo, { input }).stdout).toBe('ignored.txt\0');
    expect((await git.run(['check-ignore', '--stdin', '-z'], repo, { input })).stdout).toBe('ignored.txt\0');
  });
});

describe('nodeGitRunner().runSync when git dies from a signal', () => {
  it('throws a GitCommandError whose stderr names the signal, so a caller cannot read it as a quiet exit', () => {
    const bin = tmpDir('git-signal-');
    const originalPath = process.env.PATH;
    try {
      writeFileSync(path.join(bin, 'git'), '#!/bin/sh\nkill -9 $$\n');
      chmodSync(path.join(bin, 'git'), 0o755);
      process.env.PATH = `${bin}:${originalPath}`;
      let caught: unknown;
      try {
        nodeGitRunner().runSync(['rev-parse', 'HEAD'], bin);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(GitCommandError);
      expect((caught as GitCommandError).stderr).toMatch(/SIGKILL/);
    } finally {
      process.env.PATH = originalPath;
    }
  });
});

describe('nodeGitRunner().run when git cannot start', () => {
  it('rejects with the spawn error text, not "(no stderr)", so a caller printing the message can see why', async () => {
    await expect(nodeGitRunner().run(['--version'], '/nonexistent-dir-for-git-test')).rejects.toThrow(/ENOENT/);
  });
});
