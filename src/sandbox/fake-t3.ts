// docketship#947: the sandbox's stand-in for a remote T3 ("Beta"). It answers the three routes the bridge reads from a remote environment:
// `/health` (the unreachable banner's probe), `/.well-known/t3/environment` and `/api/orchestration/shell`. It runs as its own process so
// `sandbox t3 stop` ends it by pid and `sandbox t3 start` listens again on the same port.

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { ports } from '../ports/index.js'
import { SANDBOX_REMOTE_ENV_ID, sandboxRemoteShell } from './fixtures.js'
import { writeJson } from '../state/json-file.js'
import { SANDBOX_IDLE_ENV, sandboxIdleMs, startSandboxWatchdog, type SandboxWatchdog } from './watchdog.js'

interface FakeT3 {
  port: number
  close(): Promise<void>
}

async function startFakeT3(port: number, onRequest: () => void): Promise<FakeT3> {
  const server: Server = createServer((req, res) => {
    onRequest()
    res.setHeader('content-type', 'application/json')
    if (req.url === '/health') return void res.end('{"status":"ok"}')
    if (req.url === '/.well-known/t3/environment') return void res.end(JSON.stringify({ environmentId: SANDBOX_REMOTE_ENV_ID, serverVersion: '0.9.0', orchestrationProtocolVersion: 2 }))
    if (req.url === '/api/orchestration/shell') return void res.end(JSON.stringify(sandboxRemoteShell()))
    res.writeHead(404).end('{}')
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve())
  })
  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise((done) => (server.closeAllConnections(), server.close(() => done()))),
  }
}

/** `docketship sandbox run-fake-t3 --dir <stateDir> [--port <n>]`: the child process `sandbox up` and `sandbox t3 start` spawn. */
export async function runFakeT3Main(args: string[]): Promise<void> {
  const flag = (name: string): string | undefined => (args.indexOf(name) === -1 ? undefined : args[args.indexOf(name) + 1])
  const dir = flag('--dir')
  if (dir === undefined) throw new Error('usage: sandbox run-fake-t3 --dir <stateDir> [--port <n>]')
  // docketship#362: the hub probes this process every 400 ms while it lives, so the idle limit only ends a fake T3 whose hub is gone.
  let watchdog: SandboxWatchdog | undefined
  const fake = await startFakeT3(Number(flag('--port') ?? '0'), () => watchdog?.touch())
  writeJson(join(dir, 'fake-t3.ready'), { pid: process.pid, port: fake.port })
  const exit = (): never => process.exit(0)
  const shutdown = (): void => void fake.close().then(exit, exit)
  watchdog = startSandboxWatchdog({ dir, idleMs: sandboxIdleMs(ports().env.get(SANDBOX_IDLE_ENV)), onExpire: shutdown })
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, shutdown)
}
