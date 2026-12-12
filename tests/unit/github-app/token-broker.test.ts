// LIVE-4a (#121): reqts/github-app-read-token.md. The broker maps a repo to an installation token,
// reuses a token until 5 minutes remain, and logs a repo it cannot cover once.
import { describe, expect, it } from 'vitest';
import { createTokenBroker } from '../../../src/github-app/token-broker.js';
import { fakeGithub, rsaKeyPair, type FakeInstallation } from '../../helpers/fake-github-app.js';

const MIN = 60_000;

function setup(installations: FakeInstallation[]) {
  const { privateKey } = rsaKeyPair();
  const clock = { ms: Date.parse('2026-10-08T12:00:00Z') };
  const github = fakeGithub(installations, () => clock.ms);
  const logs: string[] = [];
  const broker = createTokenBroker({ appId: 7, privateKey, fetch: github.fetch, now: () => clock.ms, log: (m) => logs.push(m) });
  const mints = () => github.requests.filter((r) => r.method === 'POST').length;
  const lists = () => github.requests.filter((r) => r.path === '/app/installations').length;
  return { broker, github, clock, logs, mints, lists };
}

describe('token broker', () => {
  it('mints with an App JWT and returns the installation token for a covered repo', async () => {
    const t = setup([{ id: 1, login: 'example-owner' }]);
    expect(await t.broker.tokenFor('example-owner/docketship')).toBe('ghs_example-owner_1');
    const listReq = t.github.requests.find((r) => r.path === '/app/installations');
    expect(listReq?.authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  });

  it('reuses a token with 6 minutes left', async () => {
    const t = setup([{ id: 1, login: 'o' }]);
    t.github.setTtlMs(6 * MIN);
    const first = await t.broker.tokenFor('o/r');
    const second = await t.broker.tokenFor('o/r');
    expect(second).toBe(first);
    expect(t.mints()).toBe(1);
  });

  it('replaces a token with under 5 minutes left before the next call', async () => {
    const t = setup([{ id: 1, login: 'o' }]);
    t.github.setTtlMs(10 * MIN);
    const first = await t.broker.tokenFor('o/r');
    t.clock.ms += 6 * MIN; // 4 minutes left
    const second = await t.broker.tokenFor('o/r');
    expect(t.mints()).toBe(2);
    expect(second).not.toBe(first);
    expect(second).toBe('ghs_o_2');
  });

  it('covers every repo of an installation that selects all repositories, from one mint', async () => {
    const t = setup([{ id: 1, login: 'o' }]);
    await t.broker.tokenFor('o/a');
    await t.broker.tokenFor('o/b');
    expect(t.mints()).toBe(1);
  });

  it('returns null for an uncovered repo and logs once across three calls', async () => {
    const t = setup([{ id: 1, login: 'o' }]);
    for (let i = 0; i < 3; i++) expect(await t.broker.tokenFor('stranger/x')).toBeNull();
    expect(t.logs).toEqual(['github-app: no installation covers stranger/x; reading on the gh login']);
    expect(await t.broker.tokenFor('other/y')).toBeNull();
    expect(t.logs).toEqual([
      'github-app: no installation covers stranger/x; reading on the gh login',
      'github-app: no installation covers other/y; reading on the gh login',
    ]);
  });

  it('re-lists installations on a miss only when the list is older than 10 minutes', async () => {
    const t = setup([{ id: 1, login: 'o' }]);
    await t.broker.tokenFor('o/r');
    expect(t.lists()).toBe(1);
    t.github.setInstallations([{ id: 1, login: 'o' }, { id: 2, login: 'late' }]);
    t.clock.ms += 5 * MIN;
    expect(await t.broker.tokenFor('late/r')).toBeNull();
    expect(t.lists()).toBe(1);
    t.clock.ms += 6 * MIN;
    expect(await t.broker.tokenFor('late/r')).toBe('ghs_late_2');
    expect(t.lists()).toBe(2);
  });

  it('covers only the listed repos of a selected installation', async () => {
    const t = setup([{ id: 1, login: 'o', selected: ['o/in'] }]);
    expect(await t.broker.tokenFor('o/in')).toBe('ghs_o_1');
    expect(await t.broker.tokenFor('o/out')).toBeNull();
    expect(t.logs).toEqual(['github-app: no installation covers o/out; reading on the gh login']);
    expect(t.github.requests.filter((r) => r.path === '/installation/repositories')).toHaveLength(1);
  });

  it('returns null and logs a failed mint once per repo per message', async () => {
    const t = setup([{ id: 1, login: 'o' }]);
    t.github.failMints('boom');
    expect(await t.broker.tokenFor('o/r')).toBeNull();
    expect(await t.broker.tokenFor('o/r')).toBeNull();
    expect(t.logs).toHaveLength(1);
    expect(t.logs[0]).toContain('o/r');
    expect(t.logs[0]).toContain('boom');
  });

  it('makes no GitHub call for 60 s after a failed mint, then retries', async () => {
    const t = setup([{ id: 1, login: 'o' }]);
    t.github.failMints('boom');
    expect(await t.broker.tokenFor('o/r')).toBeNull();
    const after = t.github.requests.length;
    t.clock.ms += 59 * 1000;
    expect(await t.broker.tokenFor('o/r')).toBeNull();
    expect(t.github.requests.length).toBe(after);
    t.clock.ms += 2 * 1000; // 61 s since the failure
    t.github.failMints(null);
    expect(await t.broker.tokenFor('o/r')).toBe('ghs_o_1');
    expect(t.github.requests.length).toBeGreaterThan(after);
  });

  it('makes no GitHub call for 60 s after a failed installation list', async () => {
    const t = setup([{ id: 1, login: 'o' }]);
    t.github.failLists(true);
    expect(await t.broker.tokenFor('o/r')).toBeNull();
    expect(await t.broker.tokenFor('o/r')).toBeNull();
    expect(t.github.requests).toHaveLength(1);
    t.clock.ms += 61 * 1000;
    t.github.failLists(false);
    expect(await t.broker.tokenFor('o/r')).toBe('ghs_o_1');
  });

  it('logs a failure once per repo and HTTP status even when the message text changes', async () => {
    const t = setup([{ id: 1, login: 'o' }]);
    t.github.failMints('first text');
    await t.broker.tokenFor('o/r');
    t.clock.ms += 61 * 1000;
    t.github.failMints('second text');
    await t.broker.tokenFor('o/r');
    expect(t.logs).toHaveLength(1);
    expect(t.logs[0]).toContain('first text');
  });

  it('logs a network failure once per repo', async () => {
    const { privateKey } = rsaKeyPair();
    const clock = { ms: Date.parse('2026-10-08T12:00:00Z') };
    const logs: string[] = [];
    const broker = createTokenBroker({
      appId: 7,
      privateKey,
      fetch: async () => {
        throw new TypeError(`socket hang up ${clock.ms}`);
      },
      now: () => clock.ms,
      log: (m) => logs.push(m),
    });
    expect(await broker.tokenFor('o/r')).toBeNull();
    clock.ms += 61 * 1000;
    expect(await broker.tokenFor('o/r')).toBeNull();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('socket hang up');
  });

  it('carries a selected installation repo list over a re-mint', async () => {
    const t = setup([{ id: 1, login: 'o', selected: ['o/in'] }]);
    t.github.setTtlMs(10 * MIN);
    const first = await t.broker.tokenFor('o/in');
    t.clock.ms += 6 * MIN; // 4 minutes left
    const second = await t.broker.tokenFor('o/in');
    expect(second).not.toBe(first);
    expect(t.broker.cachedTokenFor('o/in')).toBe(second);
    expect(t.github.requests.filter((r) => r.path === '/installation/repositories')).toHaveLength(1);
  });

  it('cachedTokenFor returns a live cached token and null before any mint', async () => {
    const t = setup([{ id: 1, login: 'o' }]);
    expect(t.broker.cachedTokenFor('o/r')).toBeNull();
    const token = await t.broker.tokenFor('o/r');
    expect(t.broker.cachedTokenFor('o/r')).toBe(token);
    t.clock.ms += 2 * 60 * MIN;
    expect(t.broker.cachedTokenFor('o/r')).toBeNull();
  });

  it('logs a failure again after a successful mint, so fail, succeed, fail writes two lines', async () => {
    const t = setup([{ id: 1, login: 'o' }]);
    t.github.failMints('boom');
    expect(await t.broker.tokenFor('o/r')).toBeNull();
    expect(t.logs).toHaveLength(1);
    t.clock.ms += 61 * 1000;
    t.github.failMints(null);
    expect(await t.broker.tokenFor('o/r')).toBe('ghs_o_1');
    t.clock.ms += 2 * 60 * MIN; // the token has expired
    t.github.failMints('boom');
    expect(await t.broker.tokenFor('o/r')).toBeNull();
    expect(t.logs).toHaveLength(2);
    expect(t.logs[1]).toContain('boom');
  });

  it('logs a failure again after a successful installation list', async () => {
    const t = setup([{ id: 1, login: 'o' }]);
    t.github.failLists(true);
    expect(await t.broker.tokenFor('late/r')).toBeNull();
    t.clock.ms += 61 * 1000;
    t.github.failLists(false);
    expect(await t.broker.tokenFor('late/r')).toBeNull(); // the list succeeds; no installation covers late/
    t.clock.ms += 11 * MIN; // the list is stale, so a miss re-lists
    t.github.failLists(true);
    expect(await t.broker.tokenFor('late/r')).toBeNull();
    expect(t.logs.filter((l) => l.includes('list down'))).toHaveLength(2);
  });

  it('keeps an uncovered-repo line logged once across a successful re-mint', async () => {
    const t = setup([{ id: 1, login: 'o', selected: ['o/in'] }]);
    t.github.setTtlMs(10 * MIN);
    await t.broker.tokenFor('o/out');
    t.clock.ms += 6 * MIN; // inside the refresh margin, so the next call re-mints
    await t.broker.tokenFor('o/in');
    await t.broker.tokenFor('o/out');
    expect(t.logs.filter((l) => l.includes('o/out'))).toHaveLength(1);
  });

  it('returns the held token when a re-mint fails while it is still unexpired, then null once it expires', async () => {
    const t = setup([{ id: 1, login: 'o' }]);
    t.github.setTtlMs(10 * MIN);
    const first = await t.broker.tokenFor('o/r');
    t.clock.ms += 6 * MIN; // 4 minutes left: inside the 5-minute refresh margin
    t.github.failMints('boom');
    expect(await t.broker.tokenFor('o/r')).toBe(first);
    expect(t.logs).toHaveLength(1);
    const requests = t.github.requests.length;
    expect(await t.broker.tokenFor('o/r')).toBe(first); // cooldown: no GitHub call, held token still served
    expect(t.github.requests.length).toBe(requests);
    t.clock.ms += 5 * MIN; // expired
    expect(await t.broker.tokenFor('o/r')).toBeNull();
  });

  it('does not serve a held token of an installation to a repo it does not select', async () => {
    const t = setup([{ id: 1, login: 'o', selected: ['o/in'] }]);
    t.github.setTtlMs(10 * MIN);
    await t.broker.tokenFor('o/in');
    t.clock.ms += 6 * MIN;
    t.github.failMints('boom');
    expect(await t.broker.tokenFor('o/out')).toBeNull();
  });

  describe('scopedTokenFor', () => {
    it('mints with a body naming the repo, the write permissions (actions write, so a thread can rerun a stuck job), and statuses read, and returns token and expiry (docketship#4627, #46)', async () => {
      const t = setup([{ id: 1, login: 'o' }]);
      t.github.setTtlMs(60 * MIN);
      const scoped = await t.broker.scopedTokenFor?.('o/Repo');
      expect(scoped).toMatchObject({ token: 'ghs_o_1', expiresAt: t.clock.ms + 60 * MIN, cached: false });
      const mint = t.github.requests.find((r) => r.method === 'POST');
      expect(JSON.parse(mint?.body ?? '')).toEqual({ repositories: ['Repo'], permissions: { contents: 'write', pull_requests: 'write', issues: 'write', actions: 'write', statuses: 'read' } });
    });
    it('mints without actions write when the installation does not grant it, so the repo keeps its token (#46)', async () => {
      const t = setup([{ id: 1, login: 'o', permissions: { contents: 'write', pull_requests: 'write', issues: 'write', statuses: 'read', metadata: 'read' } }]);
      const scoped = await t.broker.scopedTokenFor?.('o/Repo');
      expect(scoped).toMatchObject({ token: 'ghs_o_1', cached: false });
      const mints = t.github.requests.filter((r) => r.method === 'POST');
      expect(mints.map((m) => (JSON.parse(m.body) as { permissions: Record<string, string> }).permissions.actions)).toEqual(['write', undefined]);
    });

    it('serves the cached token per repo until 5 minutes remain, then mints again', async () => {
      const t = setup([{ id: 1, login: 'o' }]);
      t.github.setTtlMs(10 * MIN);
      const first = await t.broker.scopedTokenFor?.('o/a');
      const second = await t.broker.scopedTokenFor?.('o/a');
      expect(second).toMatchObject({ token: first?.token, cached: true });
      expect(t.mints()).toBe(1);
      await t.broker.scopedTokenFor?.('o/b');
      expect(t.mints()).toBe(2);
      t.clock.ms += 6 * MIN;
      const third = await t.broker.scopedTokenFor?.('o/a');
      expect(third?.cached).toBe(false);
      expect(third?.token).not.toBe(first?.token);
    });

    it('leaves tokenFor unscoped: its mint sends no body', async () => {
      const t = setup([{ id: 1, login: 'o' }]);
      await t.broker.tokenFor('o/r');
      expect(t.github.requests.find((r) => r.method === 'POST')?.body).toBe('');
    });

    // #4396: `null` means the repo has no App, so a thread may write on the stored login; a failure must not read that way.
    it('returns null for an owner with no installation, and for a repo a selected installation leaves out', async () => {
      const t = setup([{ id: 1, login: 'o' }, { id: 2, login: 's', selected: ['s/in'] }]);
      expect(await t.broker.scopedTokenFor?.('x/r')).toBeNull();
      expect(await t.broker.scopedTokenFor?.('s/out')).toBeNull();
      expect((await t.broker.scopedTokenFor?.('s/in'))?.token).toBeTruthy();
    });

    it('throws when a mint or the installation list fails, and logs the failure', async () => {
      const t = setup([{ id: 1, login: 'o' }, { id: 2, login: 's', selected: ['s/in'] }]);
      t.github.failMints('boom');
      await expect(t.broker.scopedTokenFor!('o/r')).rejects.toThrow('boom');
      await expect(t.broker.scopedTokenFor!('s/out')).rejects.toThrow('boom');
      expect(t.logs).toContainEqual(expect.stringContaining('cannot mint a scoped token for o/r'));
      const down = setup([{ id: 1, login: 'o' }]);
      down.github.failLists(true);
      await expect(down.broker.scopedTokenFor!('o/r')).rejects.toThrow('list down');
    });
  });
});
