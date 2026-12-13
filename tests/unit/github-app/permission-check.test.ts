// docketship#134: a readiness check mints against the installation's real grants and names each permission the
// scoped token needs but the installation lacks. The fake GitHub answers `/app` and lists installation permissions.
import { describe, expect, it } from 'vitest';
import { createTokenBroker } from '../../../src/github-app/token-broker.js';
import { checkAppPermissions } from '../../../src/github-app/permission-check.js';
import { fakeGithub, rsaKeyPair, type FakeInstallation } from '../../helpers/fake-github-app.js';

const ALL = { contents: 'write', pull_requests: 'write', issues: 'write', actions: 'write', statuses: 'read' };

function setup(installations: FakeInstallation[]) {
  const { privateKey } = rsaKeyPair();
  const github = fakeGithub(installations, () => Date.parse('2026-12-13T12:00:00Z'));
  const broker = createTokenBroker({ appId: 7, privateKey, fetch: github.fetch, now: () => Date.parse('2026-12-13T12:00:00Z'), log: () => {} });
  return { broker, github };
}

describe('checkAppPermissions', () => {
  it('fails an installation that grants contents, pull_requests and issues but not actions, naming the permission and the App settings URL', async () => {
    const t = setup([{ id: 1, login: 'o', permissions: { contents: 'write', pull_requests: 'write', issues: 'write', statuses: 'read' } }]);
    const [result] = await checkAppPermissions(t.broker, ['o/r']);
    expect(result).toMatchObject({ id: 'github-app-permissions', repo: 'o/r', ok: false });
    expect(result?.detail).toContain('actions: write');
    expect(result?.detail).not.toContain('contents');
    expect(result?.fix).toContain('https://github.com/settings/apps/docketship-test/permissions');
  });

  it('reports a read grant where the token needs write', async () => {
    const t = setup([{ id: 1, login: 'o', permissions: { ...ALL, issues: 'read' } }]);
    const [result] = await checkAppPermissions(t.broker, ['o/r']);
    expect(result?.ok).toBe(false);
    expect(result?.detail).toContain('issues: write');
    expect(result?.detail).toContain('grants read');
  });

  it('fails a repo the App is not installed on with the install URL', async () => {
    const t = setup([{ id: 1, login: 'o', permissions: ALL }]);
    const [result] = await checkAppPermissions(t.broker, ['stranger/x']);
    expect(result).toMatchObject({ repo: 'stranger/x', ok: false });
    expect(result?.fix).toContain('https://github.com/apps/docketship-test/installations/new');
  });

  it('fails a repo a selected installation leaves out with the install URL', async () => {
    const t = setup([{ id: 1, login: 'o', selected: ['o/other'], permissions: ALL }]);
    const [result] = await checkAppPermissions(t.broker, ['o/r']);
    expect(result?.ok).toBe(false);
    expect(result?.fix).toContain('/installations/new');
  });

  it('passes a repo whose installation grants every permission', async () => {
    const t = setup([{ id: 1, login: 'o', permissions: ALL }]);
    const results = await checkAppPermissions(t.broker, ['o/r', 'o/s']);
    expect(results.map((r) => r.ok)).toEqual([true, true]);
  });

  it('reports a GitHub outage as a failed check naming the error', async () => {
    const t = setup([{ id: 1, login: 'o', permissions: ALL }]);
    t.github.failLists(true);
    const [result] = await checkAppPermissions(t.broker, ['o/r']);
    expect(result?.ok).toBe(false);
    expect(result?.detail).toContain('list down');
  });
});
