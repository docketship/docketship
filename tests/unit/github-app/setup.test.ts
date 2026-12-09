// LIVE-4a (#121): config wiring. No githubApp block means no broker and no log line; an unreadable
// key logs one line and the bridge runs on the login.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigSchema } from '../../../src/config/config.js';
import { createGhReadEnv } from '../../../src/github-app/gh-env.js';
import type { TokenBroker } from '../../../src/github-app/token-broker.js';
import { startGithubAppBroker } from '../../../src/github-app/setup.js'
import { fakeGithub, rsaKeyPair } from '../../helpers/fake-github-app.js';
import { tmpDir } from '../../helpers/tmp.js';

const base = {
  t3Url: 'http://127.0.0.1:3773',
  default: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'full-access', interactionMode: 'default' },
};
/** The env a read of `o/r` runs in under `broker`. */
const ghReadEnv = (broker: TokenBroker | null) => createGhReadEnv(broker).env('o/r');

describe('ConfigSchema.githubApp', () => {
  it('is absent by default', () => {
    expect(ConfigSchema.parse(base).githubApp).toBeUndefined();
  });

  it('defaults the key path to ~/.config/docketship/github-app.pem', () => {
    const parsed = ConfigSchema.parse({ ...base, githubApp: { appId: 42 } });
    expect(parsed.githubApp).toEqual({ appId: 42, privateKeyPath: path.join(os.homedir(), '.config', 'docketship', 'github-app.pem') });
  });
});

describe('startGithubAppBroker', () => {
  it('builds no broker and logs nothing when githubApp is absent', async () => {
    const logs: string[] = [];
    const broker = startGithubAppBroker(ConfigSchema.parse(base).githubApp, { log: (m) => logs.push(m) });
    expect(logs).toEqual([]);
    expect(broker).toBeNull();
    expect(await ghReadEnv(broker)).toBeUndefined();
  });

  it('logs one line and runs without a broker when the key file is unreadable', async () => {
    const logs: string[] = [];
    const broker = startGithubAppBroker({ appId: 1, privateKeyPath: '/nonexistent/github-app.pem' }, { log: (m) => logs.push(m) });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('/nonexistent/github-app.pem');
    expect(await ghReadEnv(broker)).toBeUndefined();
  });

  it('logs one line when the key file is not a PEM key', async () => {
    const dir = tmpDir('gh-app-setup-');
    const keyPath = path.join(dir, 'k.pem');
    fs.writeFileSync(keyPath, 'not a key');
    const logs: string[] = [];
    const broker = startGithubAppBroker({ appId: 1, privateKeyPath: keyPath }, { log: (m) => logs.push(m) });
    expect(logs).toHaveLength(1);
    expect(await ghReadEnv(broker)).toBeUndefined();
  });

  it('reads the key and serves GH_TOKEN for a covered repo', async () => {
    const dir = tmpDir('gh-app-setup-');
    const keyPath = path.join(dir, 'k.pem');
    fs.writeFileSync(keyPath, rsaKeyPair().privateKey, { mode: 0o600 });
    const now = Date.parse('2026-10-08T12:00:00Z');
    const github = fakeGithub([{ id: 1, login: 'o' }], () => now);
    const logs: string[] = [];
    const broker = startGithubAppBroker({ appId: 1, privateKeyPath: keyPath }, { log: (m) => logs.push(m), fetch: github.fetch, now: () => now });
    const env = await ghReadEnv(broker);
    expect(env?.GH_TOKEN).toBe('ghs_o_1');
    expect(logs).toEqual([]);
  });

  it('expands a leading ~/ in privateKeyPath to the home directory', async () => {
    const home = tmpDir('gh-app-home-');
    fs.mkdirSync(path.join(home, '.config', 'docketship'), { recursive: true });
    fs.writeFileSync(path.join(home, '.config', 'docketship', 'github-app.pem'), rsaKeyPair().privateKey, { mode: 0o600 });
    const now = Date.parse('2026-10-08T12:00:00Z');
    const github = fakeGithub([{ id: 1, login: 'o' }], () => now);
    const logs: string[] = [];
    const broker = startGithubAppBroker(
      { appId: 1, privateKeyPath: '~/.config/docketship/github-app.pem' },
      { log: (m) => logs.push(m), logError: (m) => logs.push(m), fetch: github.fetch, now: () => now, home },
    );
    expect(logs).toEqual([]);
    expect((await ghReadEnv(broker))?.GH_TOKEN).toBe('ghs_o_1');
  });

  it('names the expanded path in the failure line for a ~/ key that is missing', () => {
    const errors: string[] = [];
    startGithubAppBroker({ appId: 1, privateKeyPath: '~/missing.pem' }, { log: () => undefined, logError: (m) => errors.push(m), home: '/fake-home' });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('/fake-home/missing.pem');
  });

  it('reports an unreadable or non-PEM key through logError (not log), naming the path and never the contents', async () => {
    const dir = tmpDir('gh-app-setup-');
    const keyPath = path.join(dir, 'k.pem');
    fs.writeFileSync(keyPath, 'SECRET-CONTENT-NOT-A-KEY');
    const logs: string[] = [];
    const errors: string[] = [];
    const brokers = [
      startGithubAppBroker({ appId: 1, privateKeyPath: keyPath }, { log: (m) => logs.push(m), logError: (m) => errors.push(m) }),
      startGithubAppBroker({ appId: 1, privateKeyPath: path.join(dir, 'absent.pem') }, { log: (m) => logs.push(m), logError: (m) => errors.push(m) }),
    ];
    expect(logs).toEqual([]);
    expect(errors).toHaveLength(2);
    expect(errors[0]).toContain(keyPath);
    expect(errors[1]).toContain(path.join(dir, 'absent.pem'));
    expect(errors.join('\n')).not.toContain('SECRET-CONTENT');
    expect(brokers).toEqual([null, null]);
  });
});

