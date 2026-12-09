// Story #719: each laptop probes its own T3 server and the other laptop's /health every 60s and writes t3-health.json.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { check, fetchHealth, parseConnectStatus, type HealthDeps } from '../../launchd/t3-health.ts';
import { tmpDir } from '../helpers/tmp.js';

// Real `t3 connect status` output, captured 2026-10-19.
const CONNECT_STATUS = [
  'T3 Connect',
  '  Exposure: disabled',
  '  Authorization: missing',
  '  Environment link: provisioned',
  '  Relay: https://relay.t3.codes',
  '',
].join('\n');

interface HealthFile {
  checkedAt: string;
  connect: { exposure: string; authorization: string; environmentLink: string } | null;
  hosts: Array<{
    name: string;
    url: string;
    ok: boolean;
    status: number | null;
    ms: number;
    checkedAt: string;
    lastOkAt: string | null;
    consecutiveFailures: number;
  }>;
}

let workDir: string;
let configPath: string;
let statePath: string;
let logs: string[];
let servers: http.Server[];
let clock: number;

function listen(handler: http.RequestListener): Promise<number> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    servers.push(server);
    server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
  });
}

/** Binds an ephemeral port, then closes it, so connecting to it is refused. */
async function closedPort(): Promise<number> {
  const port = await listen((_req, res) => res.end());
  const server = servers.pop() as http.Server;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function writeConfig(hosts: Array<{ name: string; url: string }>): void {
  fs.writeFileSync(configPath, JSON.stringify({ hosts }));
}

function readHealth(): HealthFile {
  return JSON.parse(fs.readFileSync(statePath, 'utf8')) as HealthFile;
}

function deps(run: HealthDeps['run'] = () => CONNECT_STATUS): HealthDeps {
  return {
    fetchHealth,
    run,
    configPath,
    statePath,
    samplesPath: path.join(path.dirname(statePath), 'host-samples.jsonl'),
    activeThreads: () => null,
    now: () => new Date(Date.UTC(2026, 9, 19, 12, 0, clock++)),
    log: (line) => logs.push(line),
  };
}

const TAILSCALE_STATUS = JSON.stringify({
  BackendState: 'Running',
  MagicDNSSuffix: 'tail1234.ts.net',
  Self: { HostName: 'Delta-Mac', DNSName: 'delta.tail1234.ts.net.', OS: 'macOS', Online: true },
  Peer: {
    'nodekey:a': { HostName: 'alpha', DNSName: 'alpha.tail1234.ts.net.', OS: 'macOS', Online: true },
    'nodekey:b': { HostName: 'beta', DNSName: 'beta.tail1234.ts.net.', OS: 'linux', Online: false },
    'nodekey:p': { HostName: 'localhost', DNSName: 'phone.tail1234.ts.net.', OS: 'iOS', Online: true },
  },
});

/** `tailscale status --json` prints `status`; `t3 connect status` prints the connect lines. */
function runWith(status: string): HealthDeps['run'] {
  return (cmd) => (cmd === 'tailscale' ? status : CONNECT_STATUS);
}

beforeEach(() => {
  workDir = tmpDir('t3-health-test-');
  configPath = path.join(workDir, 'config', 'config.json');
  statePath = path.join(workDir, 'state', 't3-health.json');
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  logs = [];
  servers = [];
  clock = 0;
});

afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
});

describe('fetchHealth', () => {
  it('returns the status and elapsed ms of a live server', async () => {
    const port = await listen((_req, res) => res.end('ok'));
    const result = await fetchHealth(`http://127.0.0.1:${port}/health`);
    expect(result.status).toBe(200);
    expect(result.ms).toBeGreaterThanOrEqual(0);
  });

  it('returns a null status when the connection is refused', async () => {
    const port = await closedPort();
    const result = await fetchHealth(`http://127.0.0.1:${port}/health`);
    expect(result.status).toBeNull();
  });
});

describe('check', () => {
  it('probes the hosts tailscale status reports, over https, which the tailnet T3 servers answer 200 (http answers 400)', async () => {
    fs.rmSync(path.dirname(configPath), { recursive: true, force: true });
    const probed: string[] = [];
    const httpsOnly: HealthDeps['fetchHealth'] = async (url) => {
      probed.push(url);
      return { status: url.startsWith('https://') ? 200 : 400, ms: 1 };
    };

    await check({ ...deps(runWith(TAILSCALE_STATUS)), fetchHealth: httpsOnly });

    expect(probed.sort()).toEqual([
      'https://alpha.tail1234.ts.net:3773/health',
      'https://beta.tail1234.ts.net:3773/health',
      'https://delta.tail1234.ts.net:3773/health',
    ]);
    expect(
      readHealth()
        .hosts.map((h) => [h.name, h.ok, h.status])
        .sort(),
    ).toEqual([
      ['alpha', true, 200],
      ['beta', true, 200],
      ['delta', true, 200],
    ]);
  });

  it('a tailnet host that answers /health only on :3778 is ok, and the state file records the url that answered (docketship#2664)', async () => {
    fs.rmSync(path.dirname(configPath), { recursive: true, force: true });
    const only3778: HealthDeps['fetchHealth'] = async (url) => ({
      status: url.includes('alpha.') && !url.includes(':3778/') ? null : 200,
      ms: 1,
    });

    await check({ ...deps(runWith(TAILSCALE_STATUS)), fetchHealth: only3778 });

    const alpha = readHealth().hosts.find((h) => h.name === 'alpha');
    expect(alpha).toMatchObject({ ok: true, status: 200, url: 'https://alpha.tail1234.ts.net:3778/health' });
  });

  it('writes ok: true for a host answering 200 and ok: false for a refused host, and logs nothing on the first run', async () => {
    const live = await listen((_req, res) => res.end('ok'));
    const dead = await closedPort();
    writeConfig([
      { name: 'up-host', url: `http://127.0.0.1:${live}/health` },
      { name: 'down-host', url: `http://127.0.0.1:${dead}/health` },
    ]);

    await check(deps());

    const health = readHealth();
    const up = health.hosts.find((h) => h.name === 'up-host');
    const down = health.hosts.find((h) => h.name === 'down-host');
    expect(up).toMatchObject({ ok: true, status: 200, consecutiveFailures: 0 });
    expect(up?.lastOkAt).toBe(up?.checkedAt);
    expect(down).toMatchObject({ ok: false, status: null, consecutiveFailures: 1, lastOkAt: null });
    expect(health.checkedAt).toBeTypeOf('string');
    expect(logs).toEqual([]);
  });

  it('treats a non-200 answer as not ok and keeps the status', async () => {
    const port = await listen((_req, res) => {
      res.statusCode = 503;
      res.end();
    });
    writeConfig([{ name: 'sick', url: `http://127.0.0.1:${port}/health` }]);

    await check(deps());

    expect(readHealth().hosts[0]).toMatchObject({ ok: false, status: 503, consecutiveFailures: 1 });
  });

  it('resets consecutiveFailures to 0, sets lastOkAt, and logs one down -> up line when a refused host recovers', async () => {
    const live = await listen((_req, res) => res.end('ok'));
    const flaky = await listen((_req, res) => res.end('ok'));
    const flakyServer = servers[servers.length - 1] as http.Server;
    await new Promise<void>((resolve) => flakyServer.close(() => resolve()));
    writeConfig([
      { name: 'steady', url: `http://127.0.0.1:${live}/health` },
      { name: 'flaky', url: `http://127.0.0.1:${flaky}/health` },
    ]);

    await check(deps());
    const first = readHealth().hosts.find((h) => h.name === 'flaky');
    expect(first).toMatchObject({ ok: false, consecutiveFailures: 1, lastOkAt: null });
    expect(logs).toEqual([]);

    // Same port comes back up.
    await new Promise<void>((resolve) => flakyServer.listen(flaky, '127.0.0.1', () => resolve()));
    servers.push(flakyServer);
    await check(deps());

    const second = readHealth().hosts.find((h) => h.name === 'flaky');
    expect(second).toMatchObject({ ok: true, consecutiveFailures: 0 });
    expect(second?.lastOkAt).toBe(second?.checkedAt);
    expect(logs).toEqual(['flaky down -> up']);
  });

  it('logs up -> down with the status, once, and counts consecutive failures', async () => {
    const port = await listen((_req, res) => res.end('ok'));
    const server = servers[servers.length - 1] as http.Server;
    writeConfig([{ name: 'h', url: `http://127.0.0.1:${port}/health` }]);

    await check(deps());
    const okAt = readHealth().hosts[0]?.lastOkAt;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await check(deps());
    await check(deps());

    expect(readHealth().hosts[0]).toMatchObject({ ok: false, consecutiveFailures: 2, lastOkAt: okAt });
    expect(logs).toEqual(['h up -> down (status=null)']);
  });

  it('records the parsed t3 connect status', async () => {
    writeConfig([]);
    const calls: Array<[string, string[]]> = [];
    await check(
      deps((cmd, args) => {
        calls.push([cmd, args]);
        return CONNECT_STATUS;
      }),
    );
    // #5389: the job also runs zprint, ps and sysctl for the host readings; this test reads the t3 call alone.
    expect(calls.filter(([cmd]) => cmd === 't3')).toEqual([['t3', ['connect', 'status']]]);
    expect(readHealth().connect).toEqual({
      exposure: 'disabled',
      authorization: 'missing',
      environmentLink: 'provisioned',
    });
  });

  it('writes connect: null and still writes the hosts when t3 connect status fails', async () => {
    const live = await listen((_req, res) => res.end('ok'));
    writeConfig([{ name: 'h', url: `http://127.0.0.1:${live}/health` }]);

    await check(
      deps(() => {
        throw new Error('t3: command not found');
      }),
    );

    const health = readHealth();
    expect(health.connect).toBeNull();
    expect(health.hosts[0]).toMatchObject({ name: 'h', ok: true });
  });

  it('probes this machine and every peer of the tailnet, and no phone, when no config file exists', async () => {
    fs.rmSync(path.dirname(configPath), { recursive: true, force: true });
    const seen: string[] = [];
    await check({
      ...deps(runWith(TAILSCALE_STATUS)),
      fetchHealth: async (url) => {
        seen.push(url);
        return { status: 200, ms: 1 };
      },
    });
    expect(seen.sort()).toEqual([
      'https://alpha.tail1234.ts.net:3773/health',
      'https://beta.tail1234.ts.net:3773/health',
      'https://delta.tail1234.ts.net:3773/health',
    ]);
  });

  it('probes no host and still writes the state file when no config exists and tailscale status fails', async () => {
    fs.rmSync(path.dirname(configPath), { recursive: true, force: true });
    const seen: string[] = [];
    await check({
      ...deps(() => {
        throw new Error('tailscale: not found');
      }),
      fetchHealth: async (url) => {
        seen.push(url);
        return { status: 200, ms: 1 };
      },
    });
    expect(seen).toEqual([]);
    expect(readHealth().hosts).toEqual([]);
  });

  it('a config file with hosts is used as is and runs no tailscale command', async () => {
    writeConfig([{ name: 'h', url: 'http://127.0.0.1:1/health' }]);
    const commands: string[] = [];
    await check({
      ...deps((cmd, args) => {
        commands.push(`${cmd} ${args.join(' ')}`);
        return CONNECT_STATUS;
      }),
      fetchHealth: async () => ({ status: 200, ms: 1 }),
    });
    expect(commands.some((line) => line.startsWith('tailscale'))).toBe(false);
  });

  it('writes atomically through a tmp file and leaves no tmp file behind', async () => {
    writeConfig([]);
    await check(deps());
    // #5389: host-samples.jsonl sits beside t3-health.json; a stray .tmp file is what the atomic write must not leave.
    const files = fs.readdirSync(path.dirname(statePath));
    expect(files).toContain('t3-health.json');
    expect(files.filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
});

describe('parseConnectStatus', () => {
  it('reads the Exposure, Authorization and Environment link lines', () => {
    expect(parseConnectStatus(CONNECT_STATUS)).toEqual({
      exposure: 'disabled',
      authorization: 'missing',
      environmentLink: 'provisioned',
    });
  });

  it('returns null when none of the three lines are present', () => {
    expect(parseConnectStatus('something unexpected\n')).toBeNull();
  });
});
