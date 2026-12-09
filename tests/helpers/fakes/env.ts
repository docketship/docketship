// #1070: the one fake Env (environment variables, the home directory, other local programs, HTTP to hosts that are not GitHub or T3). Faults hit
// the programs and HTTP: `down` (the program is missing, the host refuses), `rate-limited` (exit 1 with a rate-limit message, HTTP 429),
// `partial` (the first half of stdout or of the body), `slow`, `flapping`. Reading a variable never fails.
import { homedir } from 'node:os'
import { join } from 'node:path'
import { RunError, type Env, type RunOptions, type RunResult } from '../../../src/ports/types.js'
import { cut, faultInjector, httpAnswer, refusedFetch, type Fault, type FaultInjector } from './fault.js'

export interface EnvScript {
  vars?: Record<string, string>
  home?: string
  /** The stdout of `<file> <args>`. Default: empty. */
  run?: (file: string, args: readonly string[], opts?: RunOptions) => string | RunResult | Promise<string | RunResult>
  /** The response to `fetch`. Default: 404 `{}`. */
  fetch?: (url: string, init?: RequestInit) => Response | Promise<Response>
  fault?: Fault
}

export interface FakeEnv {
  env: Env
  fault: FaultInjector
  /** `<file> <args>` of every program run, in order. */
  runs: string[]
  /** The URL of every request, in order. */
  fetches: string[]
  /** The program of every `spawnDetached`. */
  detached: string[]
}

const asResult = (out: string | RunResult): RunResult => (typeof out === 'string' ? { stdout: out, stderr: '' } : out)
const urlOf = (input: string | URL | Request): string => (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)

export function fakeEnv(script: EnvScript = {}): FakeEnv {
  const injector = faultInjector({ fault: script.fault ?? 'up' })
  const vars = script.vars ?? {}
  const runs: string[] = []
  const fetches: string[] = []
  const detached: string[] = []
  const failure = (file: string, v: 'down' | 'rate-limited'): RunError =>
    v === 'down' ? new RunError(`spawn ${file} ENOENT`, { code: 'ENOENT' }) : new RunError(`Command failed: ${file}\nrate limit exceeded`, { stderr: 'rate limit exceeded', code: 1 })
  const run: Env['run'] = async (file, args, opts) => {
    runs.push([file, ...args].join(' '))
    const v = await injector.verdict()
    if (v === 'down' || v === 'rate-limited') throw failure(file, v)
    const out = asResult(await (script.run?.(file, args, opts) ?? ''))
    return v === 'partial' ? { stdout: cut(out.stdout), stderr: out.stderr } : out
  }
  const runSync: Env['runSync'] = (file, args, opts) => {
    runs.push([file, ...args].join(' '))
    const v = injector.verdictSync()
    if (v === 'down' || v === 'rate-limited') throw failure(file, v)
    const out = script.run?.(file, args, opts) ?? ''
    if (out instanceof Promise) throw new Error('this fake scripts a synchronous program with an async script')
    const result = asResult(out)
    return v === 'partial' ? { stdout: cut(result.stdout), stderr: result.stderr } : result
  }
  const env: Env = {
    get: (name) => vars[name],
    all: () => ({ ...vars }),
    home: () => script.home ?? join(homedir(), '.docketship-fake-home'),
    run,
    runSync,
    spawnDetached(file) {
      const v = injector.verdictSync()
      if (v === 'down' || v === 'rate-limited') throw failure(file, v)
      detached.push(file)
      return 4242
    },
    async fetch(input, init) {
      const url = urlOf(input)
      fetches.push(url)
      const v = await injector.verdict()
      if (v === 'down') throw refusedFetch(new URL(url).host)
      return httpAnswer(v, () => (script.fetch === undefined ? new Response('{}', { status: 404 }) : script.fetch(url, init)), () => new Response('{"error":"rate limited"}', { status: 429 }))
    },
  }
  return { env, fault: injector, runs, fetches, detached }
}
