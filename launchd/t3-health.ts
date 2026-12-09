import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { healthUrls, parseTailnetStatus } from '../src/core/tailnet-nodes.ts';

export interface FetchResult {
  status: number | null;
  ms: number;
}

export interface HealthDeps {
  fetchHealth: (url: string) => Promise<FetchResult>;
  run: (cmd: string, args: string[]) => string;
  configPath: string;
  statePath: string;
  /** Where the one-line-per-run sample log lives (`host-samples.jsonl`). */
  samplesPath: string;
  /** Threads whose newest T3 run is `running`, or null when T3's database cannot be read. */
  activeThreads: () => number | null;
  now: () => Date;
  log: (line: string) => void;
}

export interface HostConfig {
  name: string;
  url: string;
  /** Every url the host's T3 may answer on, tried in order until one answers 200. `url` is probed alone when this is absent. */
  urls?: string[];
}

export interface ConnectStatus {
  exposure: string;
  authorization: string;
  environmentLink: string;
}

export interface HostHealth {
  name: string;
  url: string;
  ok: boolean;
  status: number | null;
  ms: number;
  checkedAt: string;
  lastOkAt: string | null;
  consecutiveFailures: number;
}

/** Kernel-memory readings (#5347, #5389). A reading that could not be taken is null. */
export interface KernelReading {
  /** Blocks in use in the `data.kalloc.1024` kernel zone, which leaks when a script launches a `#!` script and only a reboot frees it. */
  zoneBlocks: number | null;
  /** Resident bytes of `fseventsd`. */
  fseventsdBytes: number | null;
}

/** Whole-host load readings (#5389). A reading that could not be taken is null. */
export interface HostReading {
  swapUsedBytes: number | null;
  /** The 15-minute load average. */
  load15: number | null;
  activeThreads: number | null;
}

export interface HealthFile {
  checkedAt: string;
  connect: ConnectStatus | null;
  hosts: HostHealth[];
  kernel: KernelReading;
  host: HostReading;
  /** One line per limit the readings crossed; empty when none was. */
  warnings: string[];
}

/** One line of `host-samples.jsonl`. */
export interface HostSample extends KernelReading, HostReading {
  at: string;
}

/** #5347: the zone held 21,032,480 blocks when Studio panicked on 2026-12-03; the warning comes at about half of that. */
export const ZONE_BLOCKS_WARN = 10_000_000;
/** #5347: `fseventsd` held 19 GB on Studio before the panic. */
export const FSEVENTSD_BYTES_WARN = 2 * 1024 ** 3;
const KERNEL_ZONE = 'data.kalloc.1024';
const SAMPLE_WINDOW_MS = 24 * 60 * 60 * 1000;

const FETCH_TIMEOUT_MS = 5000;

export function defaultConfigPath(): string {
  return path.join(os.homedir(), '.config', 't3-health', 'config.json');
}

export function defaultStatePath(): string {
  return path.join(os.homedir(), '.claude', 'conductor-state', 't3-health.json');
}

export function defaultSamplesPath(): string {
  return path.join(os.homedir(), '.claude', 'conductor-state', 'host-samples.jsonl');
}

/** T3's projection database, where `T3_STATE_DB` overrides the default as it does for the bridge. */
function t3DbPath(): string {
  return process.env.T3_STATE_DB || path.join(os.homedir(), '.t3', 'userdata', 'statev2.sqlite');
}

/**
 * Threads whose newest run has status `running`: the `orchestration_v2_projection_runs` projection (`src/t3/db.ts`). `waiting` and `queued` runs use no CPU and do not count.
 */
export function countRunningThreads(dbPath: string = t3DbPath()): number | null {
  if (!fs.existsSync(dbPath)) {
    return null;
  }
  try {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 250 });
    try {
      const row = db
        .prepare(
          `SELECT COUNT(*) AS n FROM orchestration_v2_projection_threads t
           WHERE t.deleted_at IS NULL AND (SELECT r.status FROM orchestration_v2_projection_runs r
             WHERE r.thread_id = t.thread_id ORDER BY r.ordinal DESC LIMIT 1) = 'running'`,
        )
        .get() as { n?: unknown } | undefined;
      return typeof row?.n === 'number' ? row.n : null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

/** Probes a URL. A connection error or timeout yields status null. */
export async function fetchHealth(url: string): Promise<FetchResult> {
  const started = Date.now();
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    await response.body?.cancel();
    return { status: response.status, ms: Date.now() - started };
  } catch {
    return { status: null, ms: Date.now() - started };
  }
}

/** This machine and every peer `tailscale status --json` reports that can run T3, on the tailnet's domain. No tailscale output means no host. */
function tailnetHosts(run: HealthDeps['run']): HostConfig[] {
  try {
    const nodes = parseTailnetStatus(run('tailscale', ['status', '--json']));
    const domain = nodes?.domain;
    if (nodes === null || domain === null || domain === undefined) {
      return [];
    }
    const names = [...(nodes.self === null ? [] : [nodes.self]), ...nodes.peers.map((peer) => peer.name)];
    return [...new Set(names)].map((name) => {
      const urls = healthUrls(name, domain);
      return { name, url: urls[0] ?? '', urls };
    });
  } catch {
    return [];
  }
}

function readHosts(configPath: string, run: HealthDeps['run']): HostConfig[] {
  if (!fs.existsSync(configPath)) {
    return tailnetHosts(run);
  }
  const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { hosts?: HostConfig[] };
  return parsed.hosts ?? tailnetHosts(run);
}

function readPrevious(statePath: string): HealthFile | null {
  try {
    return JSON.parse(fs.readFileSync(statePath, 'utf8')) as HealthFile;
  } catch {
    return null;
  }
}

function writeAtomic(statePath: string, health: HealthFile): void {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmpPath = `${statePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(health, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, statePath);
}

const UNIT_BYTES: Record<string, number> = { K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };

/** `used = 1024.00M` of `sysctl -n vm.swapusage` as bytes. */
export function parseSwapUsedBytes(output: string): number | null {
  const match = /\bused\s*=\s*([\d.]+)\s*([KMGT])/.exec(output);
  const factor = match?.[2] === undefined ? undefined : UNIT_BYTES[match[2]];
  return match?.[1] === undefined || factor === undefined ? null : Math.round(Number(match[1]) * factor);
}

/** The third number of `{ 24.22 35.42 61.08 }` from `sysctl -n vm.loadavg`: the 15-minute average. */
export function parseLoad15(output: string): number | null {
  const match = /\{\s*[\d.]+\s+[\d.]+\s+([\d.]+)\s*\}/.exec(output);
  return match?.[1] === undefined ? null : Number(match[1]);
}

/** The `inuse` column (the seventh) of `zprint <zone>`'s row for that zone. */
export function parseZoneBlocks(output: string, zone: string): number | null {
  for (const line of output.split('\n')) {
    const columns = line.trim().split(/\s+/);
    if (columns[0] === zone) {
      const inuse = Number(columns[6]);
      return Number.isFinite(inuse) ? inuse : null;
    }
  }
  return null;
}

/** Resident bytes of every process whose command ends in `/fseventsd`, from `ps -axo rss=,comm=` (rss in KB). Null when none is listed. */
export function parseFseventsdBytes(output: string): number | null {
  let kilobytes: number | null = null;
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\S.*)$/.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined && path.basename(match[2]) === 'fseventsd') {
      kilobytes = (kilobytes ?? 0) + Number(match[1]);
    }
  }
  return kilobytes === null ? null : kilobytes * 1024;
}

function tryRead<T>(read: () => T | null): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}

/** The warning lines for the readings that crossed a limit. */
function warningsFor(kernel: KernelReading): string[] {
  const warnings: string[] = [];
  if (kernel.zoneBlocks !== null && kernel.zoneBlocks >= ZONE_BLOCKS_WARN) {
    warnings.push(`kernel zone ${KERNEL_ZONE} holds ${kernel.zoneBlocks} blocks (limit ${ZONE_BLOCKS_WARN}); only a reboot frees it`);
  }
  if (kernel.fseventsdBytes !== null && kernel.fseventsdBytes >= FSEVENTSD_BYTES_WARN) {
    warnings.push(`fseventsd holds ${kernel.fseventsdBytes} bytes (limit ${FSEVENTSD_BYTES_WARN})`);
  }
  return warnings;
}

/** Keeps the lines of `host-samples.jsonl` newer than 24 hours, appends `sample`, and swaps the file in atomically. A line that does not parse is dropped. */
function appendSample(samplesPath: string, sample: HostSample, now: Date): void {
  const cutoff = now.getTime() - SAMPLE_WINDOW_MS;
  let kept: string[] = [];
  try {
    kept = fs
      .readFileSync(samplesPath, 'utf8')
      .split('\n')
      .filter((line) => {
        try {
          return Date.parse((JSON.parse(line) as { at?: string }).at ?? '') >= cutoff;
        } catch {
          return false;
        }
      });
  } catch {
    kept = [];
  }
  fs.mkdirSync(path.dirname(samplesPath), { recursive: true });
  const tmpPath = `${samplesPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, [...kept, JSON.stringify(sample)].join('\n') + '\n', 'utf8');
  fs.renameSync(tmpPath, samplesPath);
}

/** Parses the Exposure, Authorization and Environment link lines of `t3 connect status`. */
export function parseConnectStatus(output: string): ConnectStatus | null {
  const field = (label: string): string | undefined =>
    new RegExp(`^\\s*${label}:\\s*(.+?)\\s*$`, 'm').exec(output)?.[1];
  const exposure = field('Exposure');
  const authorization = field('Authorization');
  const environmentLink = field('Environment link');
  if (exposure === undefined && authorization === undefined && environmentLink === undefined) {
    return null;
  }
  return {
    exposure: exposure ?? 'unknown',
    authorization: authorization ?? 'unknown',
    environmentLink: environmentLink ?? 'unknown',
  };
}

function readConnect(run: HealthDeps['run']): ConnectStatus | null {
  try {
    return parseConnectStatus(run('t3', ['connect', 'status']));
  } catch {
    return null;
  }
}

/** Probes the host's urls in order and stops at the first 200. Returns that probe and its url, else the first url's probe. */
async function probeHost(fetchOne: HealthDeps['fetchHealth'], host: HostConfig): Promise<FetchResult & { url: string }> {
  const urls = host.urls ?? [host.url];
  let first: (FetchResult & { url: string }) | null = null;
  for (const url of urls) {
    const probe = await fetchOne(url);
    if (probe.status === 200) {
      return { ...probe, url };
    }
    first ??= { ...probe, url };
  }
  return first ?? { status: null, ms: 0, url: host.url };
}

export async function check(deps: HealthDeps): Promise<void> {
  const hosts = readHosts(deps.configPath, deps.run);
  const previous = readPrevious(deps.statePath);
  const previousByName = new Map((previous?.hosts ?? []).map((h) => [h.name, h]));

  const results = await Promise.all(
    hosts.map(async (host): Promise<HostHealth> => {
      const probe = await probeHost(deps.fetchHealth, host);
      const checkedAt = deps.now().toISOString();
      const prior = previousByName.get(host.name);
      const ok = probe.status === 200;
      if (prior && prior.ok && !ok) {
        deps.log(`${host.name} up -> down (status=${probe.status})`);
      } else if (prior && !prior.ok && ok) {
        deps.log(`${host.name} down -> up`);
      }
      return {
        name: host.name,
        url: probe.url,
        ok,
        status: probe.status,
        ms: probe.ms,
        checkedAt,
        lastOkAt: ok ? checkedAt : (prior?.lastOkAt ?? null),
        consecutiveFailures: ok ? 0 : (prior?.consecutiveFailures ?? 0) + 1,
      };
    }),
  );

  const kernel: KernelReading = {
    zoneBlocks: tryRead(() => parseZoneBlocks(deps.run('zprint', [KERNEL_ZONE]), KERNEL_ZONE)),
    fseventsdBytes: tryRead(() => parseFseventsdBytes(deps.run('ps', ['-axo', 'rss=,comm=']))),
  };
  const host: HostReading = {
    swapUsedBytes: tryRead(() => parseSwapUsedBytes(deps.run('sysctl', ['-n', 'vm.swapusage']))),
    load15: tryRead(() => parseLoad15(deps.run('sysctl', ['-n', 'vm.loadavg']))),
    activeThreads: tryRead(deps.activeThreads),
  };
  const warnings = warningsFor(kernel);
  for (const warning of warnings) {
    deps.log(`WARN ${warning}`);
  }

  const checkedAt = deps.now();
  writeAtomic(deps.statePath, {
    checkedAt: checkedAt.toISOString(),
    connect: readConnect(deps.run),
    hosts: results,
    kernel,
    host,
    warnings,
  });
  appendSample(deps.samplesPath, { at: checkedAt.toISOString(), ...kernel, ...host }, checkedAt);
}

function defaultDeps(): HealthDeps {
  return {
    fetchHealth,
    run: (cmd, args) =>
      execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000 }),
    configPath: defaultConfigPath(),
    statePath: defaultStatePath(),
    samplesPath: defaultSamplesPath(),
    activeThreads: () => countRunningThreads(),
    now: () => new Date(),
    log: (line) => console.log(`${new Date().toISOString()} ${line}`),
  };
}

async function main(): Promise<void> {
  await check(defaultDeps());
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  await main();
}
