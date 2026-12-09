// Story #5389: the health job records the kernel zone, fseventsd, swap, load and running-thread readings, warns on the two leaks, and keeps a 24-hour sample log.
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { check, type HealthDeps } from '../../launchd/t3-health.ts';
import { tmpDir } from '../helpers/tmp.js';

// Real output captured 2026-12-04; the zone row's inuse count is the reading in #5389.
const ZPRINT = [
  '                            elem         cur         max        cur         max         cur  alloc  alloc    ',
  'zone name                   size        size        size      #elts       #elts       inuse   size  count    ',
  '-------------------------------------------------------------------------------------------------------------',
  'data.kalloc.1024            1024          0K          0K          0           0     1006833     0K      0   ',
  '',
].join('\n');
const SWAP = 'total = 0.00M  used = 1024.00M  free = 0.00M  (encrypted)\n';
const LOADAVG = '{ 24.22 35.42 61.08 }\n';
const PS = [
  '  9280 /System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/FSEvents.framework/Versions/A/Support/fseventsd',
  '123456 /usr/local/bin/node',
  '',
].join('\n');

interface Readings {
  zprint: string;
  swap: string;
  loadavg: string;
  ps: string;
}

const GOOD: Readings = { zprint: ZPRINT, swap: SWAP, loadavg: LOADAVG, ps: PS };

let workDir: string;
let statePath: string;
let samplesPath: string;
let logs: string[];
let clock: Date;

/** A `run` that answers the four host commands from `readings` and every other command with an empty string. */
function runWith(readings: Readings, seen: string[] = []): HealthDeps['run'] {
  return (cmd, args) => {
    const line = `${cmd} ${args.join(' ')}`;
    seen.push(line);
    if (cmd === 'zprint') return readings.zprint;
    if (cmd === 'sysctl' && args.includes('vm.swapusage')) return readings.swap;
    if (cmd === 'sysctl' && args.includes('vm.loadavg')) return readings.loadavg;
    if (cmd === 'ps') return readings.ps;
    return '';
  };
}

function deps(overrides: Partial<HealthDeps> = {}): HealthDeps {
  return {
    fetchHealth: async () => ({ status: 200, ms: 1 }),
    run: runWith(GOOD),
    configPath: path.join(workDir, 'config.json'),
    statePath,
    samplesPath,
    activeThreads: () => 7,
    now: () => clock,
    log: (line) => logs.push(line),
    ...overrides,
  };
}

function readState(): { kernel: Record<string, unknown>; host: Record<string, unknown>; warnings: string[] } {
  return JSON.parse(fs.readFileSync(statePath, 'utf8')) as ReturnType<typeof readState>;
}

function readSamples(): Array<Record<string, unknown>> {
  return fs
    .readFileSync(samplesPath, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

beforeEach(() => {
  workDir = tmpDir('t3-health-kernel-');
  fs.writeFileSync(path.join(workDir, 'config.json'), JSON.stringify({ hosts: [] }));
  statePath = path.join(workDir, 'state', 't3-health.json');
  samplesPath = path.join(workDir, 'state', 'host-samples.jsonl');
  logs = [];
  clock = new Date('2026-12-04T17:00:00.000Z');
});

describe('check readings', () => {
  it('writes kernel.zoneBlocks, kernel.fseventsdBytes, host.swapUsedBytes, host.load15 and host.activeThreads', async () => {
    await check(deps());
    const state = readState();
    expect(state.kernel).toEqual({ zoneBlocks: 1_006_833, fseventsdBytes: 9280 * 1024 });
    expect(state.host).toEqual({ swapUsedBytes: 1024 * 1024 * 1024, load15: 61.08, activeThreads: 7 });
    expect(state.warnings).toEqual([]);
  });

  it('reads the zone with `zprint data.kalloc.1024` and the load with `sysctl -n vm.loadavg`', async () => {
    const seen: string[] = [];
    await check(deps({ run: runWith(GOOD, seen) }));
    expect(seen).toContain('zprint data.kalloc.1024');
    expect(seen).toContain('sysctl -n vm.loadavg');
    expect(seen).toContain('sysctl -n vm.swapusage');
  });

  it('writes null for a reading whose command fails or prints something unexpected, and still writes the others', async () => {
    const run: HealthDeps['run'] = (cmd, args) => {
      if (cmd === 'zprint') throw new Error('zprint: not permitted');
      return runWith({ ...GOOD, loadavg: 'garbage\n' })(cmd, args);
    };
    await check(deps({ run, activeThreads: () => null }));
    const state = readState();
    expect(state.kernel).toEqual({ zoneBlocks: null, fseventsdBytes: 9280 * 1024 });
    expect(state.host).toEqual({ swapUsedBytes: 1024 * 1024 * 1024, load15: null, activeThreads: null });
  });

  it('writes null fseventsdBytes when no fseventsd process is listed', async () => {
    await check(deps({ run: runWith({ ...GOOD, ps: '123456 /usr/local/bin/node\n' }) }));
    expect(readState().kernel.fseventsdBytes).toBeNull();
  });
});

describe('check warnings', () => {
  it('warns at 10 million zone blocks, in the file and in the log', async () => {
    await check(deps({ run: runWith({ ...GOOD, zprint: ZPRINT.replace('1006833', '10000000') }) }));
    const state = readState();
    expect(state.warnings).toHaveLength(1);
    expect(state.warnings[0]).toContain('data.kalloc.1024');
    expect(logs.some((line) => line.includes('WARN') && line.includes('data.kalloc.1024'))).toBe(true);
  });

  it('does not warn at 9,999,999 zone blocks', async () => {
    await check(deps({ run: runWith({ ...GOOD, zprint: ZPRINT.replace('1006833', '9999999') }) }));
    expect(readState().warnings).toEqual([]);
  });

  it('warns at 2 GB of fseventsd and not below it', async () => {
    const twoGbKb = 2 * 1024 * 1024;
    await check(deps({ run: runWith({ ...GOOD, ps: `${twoGbKb} /x/fseventsd\n` }) }));
    expect(readState().warnings.some((w) => w.includes('fseventsd'))).toBe(true);
    await check(deps({ run: runWith({ ...GOOD, ps: `${twoGbKb - 1} /x/fseventsd\n` }) }));
    expect(readState().warnings).toEqual([]);
  });

  it('writes both warnings when both limits are crossed', async () => {
    await check(
      deps({ run: runWith({ ...GOOD, zprint: ZPRINT.replace('1006833', '21032480'), ps: `${3 * 1024 * 1024} /x/fseventsd\n` }) }),
    );
    expect(readState().warnings).toHaveLength(2);
  });
});

describe('host-samples.jsonl', () => {
  it('appends one line per run holding the time and the five readings', async () => {
    await check(deps());
    clock = new Date('2026-12-04T17:01:00.000Z');
    await check(deps());
    const samples = readSamples();
    expect(samples).toHaveLength(2);
    expect(samples[1]).toEqual({
      at: '2026-12-04T17:01:00.000Z',
      zoneBlocks: 1_006_833,
      fseventsdBytes: 9280 * 1024,
      swapUsedBytes: 1024 * 1024 * 1024,
      load15: 61.08,
      activeThreads: 7,
    });
  });

  it('keeps only the last 24 hours', async () => {
    fs.mkdirSync(path.dirname(samplesPath), { recursive: true });
    fs.writeFileSync(
      samplesPath,
      [
        JSON.stringify({ at: '2026-12-03T16:59:59.000Z', load15: 1 }),
        JSON.stringify({ at: '2026-12-03T17:00:00.000Z', load15: 2 }),
        JSON.stringify({ at: '2026-12-04T16:59:00.000Z', load15: 3 }),
        '',
      ].join('\n'),
    );
    await check(deps());
    expect(readSamples().map((s) => s.load15)).toEqual([2, 3, 61.08]);
  });

  it('drops a line it cannot parse and keeps the rest', async () => {
    fs.mkdirSync(path.dirname(samplesPath), { recursive: true });
    fs.writeFileSync(samplesPath, `not json\n${JSON.stringify({ at: '2026-12-04T16:00:00.000Z', load15: 5 })}\n`);
    await check(deps());
    expect(readSamples().map((s) => s.load15)).toEqual([5, 61.08]);
  });

  it('leaves no .tmp file beside the log and the state file', async () => {
    await check(deps());
    expect(fs.readdirSync(path.dirname(statePath)).sort()).toEqual(['host-samples.jsonl', 't3-health.json']);
  });
});
