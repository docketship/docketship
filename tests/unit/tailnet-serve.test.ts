import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { sync, type SyncDeps } from '../../launchd/tailnet-serve.ts';
import { tmpDir } from '../helpers/tmp.js';

// Real `lsof -nP -iTCP -sTCP:LISTEN -a -u <user> -Fcn` sample, captured 2026-09-27.
// Includes the existing T3 Connect (3773) and picker bridge (8974, not shown
// here because it wasn't listening at capture time -- 8974 is covered via the
// serve-status fixture instead) plus three dev servers on 4321-4323.
const LSOF_OUTPUT = [
  'p993',
  'ccrapportd',
  'f15',
  'n*:65201',
  'p1048',
  'cControlCenter',
  'f9',
  'n*:7000',
  'p4761',
  'cpython3.1',
  'f3',
  'n127.0.0.1:8990',
  'p8693',
  'cnode',
  'f39',
  'n[::1]:4323',
  'p13507',
  'cnode',
  'f18',
  'n[::1]:4322',
  'p22345',
  'cT3\\x20Code',
  'f21',
  'n*:3773',
  'p23933',
  'cnode',
  'f30',
  'n[::1]:4321',
].join('\n');

// Real `tailscale serve status --json` sample, captured 2026-09-27. 443 is
// T3 Connect, 8974 is the picker bridge; both must never be touched.
const SERVE_STATUS_JSON = JSON.stringify({
  TCP: {
    '443': { HTTPS: true },
    '8974': { HTTPS: true },
  },
  Web: {
    'beta.tailnet-example.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3773' } } },
    'beta.tailnet-example.ts.net:8974': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8974' } } },
  },
});

// Real `tailscale status --json` .Self.DNSName, captured 2026-09-27 (trailing dot).
const TAILSCALE_STATUS_JSON = JSON.stringify({ Self: { DNSName: 'beta.tailnet-example.ts.net.' } });

interface Call {
  cmd: string;
  args: string[];
}

let workDir: string;
let configPath: string;
let statePath: string;
let calls: Call[];

function makeRun(overrides: { lsof?: string; serveStatus?: string; tailscaleStatus?: string } = {}) {
  const lsof = overrides.lsof ?? LSOF_OUTPUT;
  const serveStatus = overrides.serveStatus ?? SERVE_STATUS_JSON;
  const tailscaleStatus = overrides.tailscaleStatus ?? TAILSCALE_STATUS_JSON;

  return (cmd: string, args: string[]): string => {
    calls.push({ cmd, args });
    if (cmd === 'lsof') return lsof;
    if (cmd === 'tailscale' && args[0] === 'serve' && args[1] === 'status') return serveStatus;
    if (cmd === 'tailscale' && args[0] === 'status') return tailscaleStatus;
    return '';
  };
}

function readState(): { ports: number[] } {
  return JSON.parse(fs.readFileSync(statePath, 'utf8'));
}

function serveCalls(): Call[] {
  return calls.filter((c) => c.cmd === 'tailscale' && c.args[0] === 'serve' && c.args[1] !== 'status');
}

beforeEach(() => {
  workDir = tmpDir('tailnet-serve-test-');
  configPath = path.join(workDir, 'config.json');
  statePath = path.join(workDir, 'state.json');
  calls = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

function deps(overrides: Parameters<typeof makeRun>[0] = {}): SyncDeps {
  return { run: makeRun(overrides), configPath, statePath };
}

describe('sync', () => {
  it('maps a new in-range listening port with exactly one --bg call and records it in state', () => {
    sync(deps());

    const bgCalls = serveCalls().filter((c) => c.args.includes('--bg'));
    const port4321Calls = bgCalls.filter((c) => c.args.includes('--https=4321'));
    expect(port4321Calls).toHaveLength(1);
    expect(port4321Calls[0]?.args).toEqual(['serve', '--bg', '--https=4321', 'http://localhost:4321']);

    // 7000 (ControlCenter/AirPlay) and 8990 (python3.1) are in range but are
    // not dev-server commands, so only the three node servers get mapped.
    expect(readState().ports.sort((a, b) => a - b)).toEqual([4321, 4322, 4323]);
  });

  it('never calls serve for an already-mapped port (443/3773, 8974)', () => {
    sync(deps());

    const calledPorts = serveCalls()
      .map((c) => c.args.find((a) => a.startsWith('--https=')))
      .filter((a): a is string => Boolean(a))
      .map((a) => Number(a.replace('--https=', '')));

    expect(calledPorts).not.toContain(3773);
    expect(calledPorts).not.toContain(8974);
    expect(calledPorts).not.toContain(443);
  });

  it('never calls serve for an excluded or out-of-range port', () => {
    fs.writeFileSync(configPath, JSON.stringify({ ranges: [[3000, 9999]], exclude: [3773, 8974, 4322] }));

    sync(deps());

    const calledPorts = serveCalls()
      .map((c) => c.args.find((a) => a.startsWith('--https=')))
      .filter((a): a is string => Boolean(a))
      .map((a) => Number(a.replace('--https=', '')));

    // 65201 sits outside the default 3000-9999 range; 4322 is in range but
    // excluded by this test's config.
    expect(calledPorts).not.toContain(65201);
    expect(calledPorts).not.toContain(4322); // excluded by config
  });

  it('maps a non-default command only when config lists it', () => {
    fs.writeFileSync(configPath, JSON.stringify({ commands: ['node', 'python3.1'] }));

    sync(deps());

    expect(readState().ports.sort((a, b) => a - b)).toEqual([4321, 4322, 4323, 8990]);
  });

  it('turns off and drops a state port that stopped listening', () => {
    fs.writeFileSync(statePath, JSON.stringify({ ports: [4321, 5555] }));

    sync(deps());

    const offCalls = serveCalls().filter((c) => c.args.includes('off'));
    expect(offCalls).toHaveLength(1);
    expect(offCalls[0]?.args).toEqual(['serve', '--https=5555', 'off']);
    expect(readState().ports).not.toContain(5555);
  });

  it('never removes a mapping missing from its state', () => {
    // 8974 is mapped via tailscale (not listening in this lsof snapshot) but
    // is absent from state.json entirely.
    fs.writeFileSync(statePath, JSON.stringify({ ports: [] }));

    sync(deps());

    const offCalls = serveCalls().filter((c) => c.args.includes('off'));
    expect(offCalls.some((c) => c.args.includes('--https=8974'))).toBe(false);
  });

  it('makes no serve calls on a second run with no change', () => {
    sync(deps());
    calls = [];

    sync(deps());

    expect(serveCalls()).toHaveLength(0);
  });

  it('logs nothing when a run makes no change', () => {
    sync(deps());
    vi.mocked(console.log).mockClear();

    sync(deps());

    expect(console.log).not.toHaveBeenCalled();
  });

  it('carries the DNS name without its trailing dot to launchctl setenv', () => {
    sync(deps());

    const setenvCalls = calls.filter((c) => c.cmd === 'launchctl' && c.args[0] === 'setenv');
    expect(setenvCalls).toHaveLength(1);
    expect(setenvCalls[0]?.args).toEqual([
      'setenv',
      '__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS',
      'beta.tailnet-example.ts.net',
    ]);
  });

  it('logs an add line prefixed with an ISO timestamp', () => {
    sync(deps());

    const logged = vi.mocked(console.log).mock.calls.map((c) => String(c[0]));
    const addLine = logged.find((l) => l.includes('4321'));
    expect(addLine).toBeDefined();
    expect(addLine).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/);
  });

  it('continues to the next port when one tailscale serve call fails', () => {
    const failingRun = (cmd: string, args: string[]): string => {
      calls.push({ cmd, args });
      if (cmd === 'lsof') return LSOF_OUTPUT;
      if (cmd === 'tailscale' && args[0] === 'serve' && args[1] === 'status') return SERVE_STATUS_JSON;
      if (cmd === 'tailscale' && args[0] === 'status') return TAILSCALE_STATUS_JSON;
      if (cmd === 'tailscale' && args.includes('--https=4321')) {
        throw new Error('tailscale serve failed for 4321');
      }
      return '';
    };

    sync({ run: failingRun, configPath, statePath });

    const bgCalls = calls.filter((c) => c.args.includes('--bg'));
    expect(bgCalls.some((c) => c.args.includes('--https=4322'))).toBe(true);
    expect(bgCalls.some((c) => c.args.includes('--https=4323'))).toBe(true);
    expect(readState().ports).not.toContain(4321);
    expect(console.error).toHaveBeenCalled();
  });
});
