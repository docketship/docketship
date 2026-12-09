import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export interface SyncDeps {
  run: (cmd: string, args: string[]) => string;
  configPath: string;
  statePath: string;
}

interface TailnetConfig {
  ranges: Array<[number, number]>;
  exclude: number[];
  /** lsof command names (`c` field) that count as dev servers. Keeps AirPlay, Raycast, Docker and similar listeners off the tailnet. */
  commands: string[];
}

interface TailnetState {
  ports: number[];
}

const DEFAULT_CONFIG: TailnetConfig = {
  ranges: [[3000, 9999]],
  exclude: [3773],
  commands: ['node', 'bun', 'deno'],
};

const ALLOWED_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost', '*']);

export function configDir(): string {
  return path.join(os.homedir(), '.config', 'tailnet-serve');
}

export function defaultConfigPath(): string {
  return path.join(configDir(), 'config.json');
}

export function defaultStatePath(): string {
  return path.join(configDir(), 'state.json');
}

function readConfig(configPath: string): TailnetConfig {
  if (!fs.existsSync(configPath)) {
    return DEFAULT_CONFIG;
  }
  const raw = fs.readFileSync(configPath, 'utf8');
  const parsed = JSON.parse(raw) as Partial<TailnetConfig>;
  return {
    ranges: parsed.ranges ?? DEFAULT_CONFIG.ranges,
    exclude: parsed.exclude ?? DEFAULT_CONFIG.exclude,
    commands: parsed.commands ?? DEFAULT_CONFIG.commands,
  };
}

function readState(statePath: string): TailnetState {
  if (!fs.existsSync(statePath)) {
    return { ports: [] };
  }
  const raw = fs.readFileSync(statePath, 'utf8');
  const parsed = JSON.parse(raw) as Partial<TailnetState>;
  return { ports: parsed.ports ?? [] };
}

function writeState(statePath: string, state: TailnetState): void {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(state) + '\n', 'utf8');
}

function parseListenLine(line: string): { host: string; port: number } | null {
  if (!line.startsWith('n')) {
    return null;
  }
  const addr = line.slice(1);
  let host: string;
  let portText: string;
  if (addr.startsWith('[')) {
    const closeIndex = addr.indexOf(']');
    if (closeIndex === -1) {
      return null;
    }
    host = addr.slice(0, closeIndex + 1);
    const rest = addr.slice(closeIndex + 1);
    portText = rest.startsWith(':') ? rest.slice(1) : '';
  } else {
    const colonIndex = addr.lastIndexOf(':');
    if (colonIndex === -1) {
      return null;
    }
    host = addr.slice(0, colonIndex);
    portText = addr.slice(colonIndex + 1);
  }
  const port = Number(portText);
  if (!Number.isInteger(port)) {
    return null;
  }
  return { host, port };
}

/** Parses `lsof -Fcn` output; each `c` line names the command for the `n` lines that follow it. */
function parseListeningPorts(lsofOutput: string, commands: ReadonlySet<string>): Set<number> {
  const ports = new Set<number>();
  let command = '';
  for (const line of lsofOutput.split('\n')) {
    if (line.startsWith('p')) {
      command = '';
      continue;
    }
    if (line.startsWith('c')) {
      command = line.slice(1);
      continue;
    }
    const parsed = parseListenLine(line);
    if (parsed && ALLOWED_HOSTS.has(parsed.host) && commands.has(command)) {
      ports.add(parsed.port);
    }
  }
  return ports;
}

function parseMappedPorts(serveStatusJson: string): Set<number> {
  const ports = new Set<number>();
  let parsed: { TCP?: Record<string, unknown>; Web?: Record<string, unknown> };
  try {
    parsed = JSON.parse(serveStatusJson);
  } catch {
    return ports;
  }
  for (const key of Object.keys(parsed.TCP ?? {})) {
    const port = Number(key);
    if (Number.isInteger(port)) {
      ports.add(port);
    }
  }
  for (const key of Object.keys(parsed.Web ?? {})) {
    const colonIndex = key.lastIndexOf(':');
    if (colonIndex === -1) {
      continue;
    }
    const port = Number(key.slice(colonIndex + 1));
    if (Number.isInteger(port)) {
      ports.add(port);
    }
  }
  return ports;
}

function parseDnsName(statusJson: string): string | undefined {
  let parsed: { Self?: { DNSName?: string } };
  try {
    parsed = JSON.parse(statusJson);
  } catch {
    return undefined;
  }
  const dnsName = parsed.Self?.DNSName;
  if (!dnsName) {
    return undefined;
  }
  return dnsName.endsWith('.') ? dnsName.slice(0, -1) : dnsName;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isInRange(port: number, ranges: Array<[number, number]>): boolean {
  return ranges.some(([start, end]) => port >= start && port <= end);
}

export function sync(deps: SyncDeps): void {
  const config = readConfig(deps.configPath);
  const state = readState(deps.statePath);

  const lsofOutput = deps.run('lsof', [
    '-nP',
    '-iTCP',
    '-sTCP:LISTEN',
    '-a',
    '-u',
    os.userInfo().username,
    '-Fcn',
  ]);
  const listeningPorts = parseListeningPorts(lsofOutput, new Set(config.commands));

  const serveStatusRaw = deps.run('tailscale', ['serve', 'status', '--json']);
  const mappedPorts = parseMappedPorts(serveStatusRaw);

  const nextPorts = new Set(state.ports);

  for (const port of listeningPorts) {
    const alreadyOwned = state.ports.includes(port);
    if (
      !isInRange(port, config.ranges) ||
      config.exclude.includes(port) ||
      mappedPorts.has(port) ||
      alreadyOwned
    ) {
      continue;
    }
    try {
      deps.run('tailscale', ['serve', '--bg', `--https=${port}`, `http://localhost:${port}`]);
      nextPorts.add(port);
      console.log(`${new Date().toISOString()} add ${port}`);
    } catch (err) {
      console.error(`${new Date().toISOString()} failed to map port ${port}: ${errorMessage(err)}`);
    }
  }

  for (const port of state.ports) {
    if (listeningPorts.has(port)) {
      continue;
    }
    try {
      deps.run('tailscale', ['serve', `--https=${port}`, 'off']);
      nextPorts.delete(port);
      console.log(`${new Date().toISOString()} remove ${port}`);
    } catch (err) {
      console.error(`${new Date().toISOString()} failed to remove port ${port}: ${errorMessage(err)}`);
    }
  }

  writeState(deps.statePath, { ports: [...nextPorts].sort((a, b) => a - b) });

  const statusRaw = deps.run('tailscale', ['status', '--json']);
  const host = parseDnsName(statusRaw);
  if (host) {
    deps.run('launchctl', ['setenv', '__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS', host]);
  }
}

function defaultDeps(): SyncDeps {
  return {
    run: (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
    configPath: defaultConfigPath(),
    statePath: defaultStatePath(),
  };
}

function main(): void {
  sync(defaultDeps());
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  main();
}
