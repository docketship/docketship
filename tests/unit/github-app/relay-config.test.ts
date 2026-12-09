// LIVE-7 (#138): config wiring. No relay block, or an unreadable session, means no source and the bridge runs as before.
// #1423: a `webhook` block is no longer read; the schema drops it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigSchema, type Config } from '../../../src/config/config.js';
import type { RelaySocket } from '../../../src/github-app/relay-source.js';
import { createDeliveries } from '../../../src/github-app/relay-deliveries.js';
import { fakeClock } from '../../helpers/fake-clock.js';
import { realTmpDir } from '../../helpers/tmp.js';

const base = {
  t3Url: 'http://127.0.0.1:3773',
  default: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'full-access', interactionMode: 'default' },
};
const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});
const tmp = (): string => {
  const d = realTmpDir('webhook-config-');
  return d;
};

describe('ConfigSchema.webhook', () => {
  it('is not a config key: a leftover block parses and is dropped (#1423)', () => {
    const parsed = ConfigSchema.parse({ ...base, githubApp: { appId: 1 }, webhook: { port: 1, channelUrl: 'https://smee.example/abc', funnelUrl: 'https://f.example/x' } });
    expect(parsed).not.toHaveProperty('webhook');
  });
});

describe('ConfigSchema.relay', () => {
  const relay = { url: 'https://relay.example.dev', clientId: 'Iv1.client' };

  it('is absent by default', () => {
    expect(ConfigSchema.parse(base).relay).toBeUndefined();
  });

  it('defaults sessionPath to ~/.config/docketship/relay-session', () => {
    const parsed = ConfigSchema.parse({ ...base, relay });
    expect(parsed.relay).toEqual({ ...relay, sessionPath: path.join(os.homedir(), '.config', 'docketship', 'relay-session') });
  });

  it('needs no githubApp', () => {
    const result = ConfigSchema.safeParse({ ...base, relay });
    expect(result.success).toBe(true);
    expect(result.data?.relay?.url).toBe(relay.url);
  });

  it('needs a url that parses and a non-empty clientId', () => {
    expect(ConfigSchema.safeParse({ ...base, relay: { clientId: 'x' } }).success).toBe(false);
    expect(ConfigSchema.safeParse({ ...base, relay: { url: 'not a url', clientId: 'x' } }).success).toBe(false);
    expect(ConfigSchema.safeParse({ ...base, relay: { url: relay.url } }).success).toBe(false);
    expect(ConfigSchema.safeParse({ ...base, relay: { ...relay, clientId: '' } }).success).toBe(false);
  });
});

describe('createDeliveries', () => {
  const relay = { url: 'https://relay.example.dev', clientId: 'Iv1.client' };
  const config = (sessionPath: string): Config => ConfigSchema.parse({ ...base, stateDir: tmp(), relay: { ...relay, sessionPath } });
  const recorder = () => {
    const opened: Array<{ url: string; headers: Record<string, string> }> = [];
    const socket = (url: string, headers: Record<string, string>): RelaySocket => {
      opened.push({ url, headers });
      return { send: () => undefined, close: () => undefined, onMessage: () => undefined, onClose: () => undefined };
    };
    return { opened, socket };
  };

  it('returns a source that opens /bridge with the session file\'s contents (trailing newline dropped) as the bearer token', () => {
    const dir = tmp();
    const sessionPath = path.join(dir, 'relay-session');
    fs.writeFileSync(sessionPath, 'sess-from-file\n', { mode: 0o600 });
    const logs: string[] = [];
    const rec = recorder();
    const source = createDeliveries(config(sessionPath), { log: (m) => logs.push(m), socket: rec.socket });
    expect(source).toBeDefined();
    stops.push(source!.connect({ connected: () => undefined, delivery: () => undefined }));
    expect(rec.opened).toHaveLength(1);
    expect(new URL(rec.opened[0]!.url).pathname).toBe('/bridge');
    expect(rec.opened[0]!.headers).toEqual({ Authorization: 'Bearer sess-from-file' });
    expect(logs).toEqual([]);
  });

  it('expands ~/ in sessionPath under home', () => {
    const home = tmp();
    fs.writeFileSync(path.join(home, 'relay-session'), 'sess-home', { mode: 0o600 });
    const rec = recorder();
    const source = createDeliveries(config('~/relay-session'), { log: () => undefined, home, socket: rec.socket });
    stops.push(source!.connect({ connected: () => undefined, delivery: () => undefined }));
    expect(rec.opened[0]!.headers).toEqual({ Authorization: 'Bearer sess-home' });
  });

  it('on a 4401 refreshes the saved user token once, posts it for a new session, saves it, and reconnects with the new bearer', async () => {
    const dir = tmp();
    const sessionPath = path.join(dir, 'relay-session');
    const tokenPath = path.join(dir, 'github-user-token.json');
    fs.writeFileSync(sessionPath, 'sess-old\n', { mode: 0o600 });
    fs.writeFileSync(tokenPath, JSON.stringify({ accessToken: 'ghu_old', refreshToken: 'ghr_old', expiresAt: 1 }), { mode: 0o600 });
    const clock = fakeClock(1_000_000);
    const requests: Array<{ url: string; body: string }> = [];
    const doFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      requests.push({ url, body: String(init?.body ?? '') });
      if (url === 'https://github.com/login/oauth/access_token') {
        return Response.json({ access_token: 'ghu_new', refresh_token: 'ghr_new', expires_in: 28_800 });
      }
      if (url === 'https://relay.example.dev/session') return Response.json({ session: 'sess-new', login: 'octo' }, { status: 201 });
      return new Response('unexpected', { status: 500 });
    };
    const opened: Array<{ url: string; headers: Record<string, string> }> = [];
    const closeFns: Array<(code: number) => void> = [];
    const socket = (url: string, headers: Record<string, string>): RelaySocket => {
      opened.push({ url, headers });
      return { send: () => undefined, close: () => undefined, onMessage: () => undefined, onClose: (fn) => void closeFns.push(fn) };
    };
    const logs: string[] = [];
    const source = createDeliveries(config(sessionPath), { log: (m) => logs.push(m), socket, fetch: doFetch, clock });
    stops.push(source!.connect({ connected: () => undefined, delivery: () => undefined }));
    closeFns.at(-1)!(4401);
    await vi.waitFor(() => expect(opened).toHaveLength(2));

    expect(opened[1]!.headers).toEqual({ Authorization: 'Bearer sess-new' });
    expect(requests.map((r) => r.url)).toEqual(['https://github.com/login/oauth/access_token', 'https://relay.example.dev/session']);
    expect(new URLSearchParams(requests[0]!.body).toString()).toBe('client_id=Iv1.client&grant_type=refresh_token&refresh_token=ghr_old');
    expect(JSON.parse(requests[1]!.body)).toEqual({ githubToken: 'ghu_new' });
    expect(fs.readFileSync(sessionPath, 'utf8')).toBe('sess-new');
    expect(JSON.parse(fs.readFileSync(tokenPath, 'utf8'))).toEqual({ accessToken: 'ghu_new', refreshToken: 'ghr_new', expiresAt: 1_000_000 + 28_800_000 });
    expect(logs.join('\n')).not.toContain('ghu_new');
    expect(logs.join('\n')).not.toContain('ghr_new');
  });

  it('on a 4401 with no saved user token says relay-login must run and opens no second socket', async () => {
    const dir = tmp();
    const sessionPath = path.join(dir, 'relay-session');
    fs.writeFileSync(sessionPath, 'sess-old', { mode: 0o600 });
    const opened: string[] = [];
    const closeFns: Array<(code: number) => void> = [];
    const socket = (url: string): RelaySocket => {
      opened.push(url);
      return { send: () => undefined, close: () => undefined, onMessage: () => undefined, onClose: (fn) => void closeFns.push(fn) };
    };
    const logs: string[] = [];
    const source = createDeliveries(config(sessionPath), { log: (m) => logs.push(m), socket });
    stops.push(source!.connect({ connected: () => undefined, delivery: () => undefined }));
    closeFns.at(-1)!(4401);
    await vi.waitFor(() => expect(logs.join('\n')).toContain('could not renew the session'));
    expect(opened).toHaveLength(1);
  });

  it('logs one line naming the session path and relay-login, and returns no source, when the session file is missing', () => {
    const sessionPath = path.join(tmp(), 'relay-session');
    const logs: string[] = [];
    expect(createDeliveries(config(sessionPath), { log: (m) => logs.push(m) })).toBeUndefined();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('relay-login');
    expect(logs[0]).toContain(sessionPath);
  });

  it('treats an empty session file like a missing one', () => {
    const sessionPath = path.join(tmp(), 'relay-session');
    fs.writeFileSync(sessionPath, '\n');
    const logs: string[] = [];
    expect(createDeliveries(config(sessionPath), { log: (m) => logs.push(m) })).toBeUndefined();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('relay-login');
  });
});
