// #1070: the one fake GitHubPort. Faults: `down` (gh cannot connect, fetch is refused), `rate-limited` (HTTP 403 and the rate-limit text),
// `partial` (the first half of every body), `slow` (every call waits), `flapping` (down on odd calls).
import type { Fetch, GhRunOptions, GitHubPort } from '../../../src/ports/types.js'
import { httpAnswer, refusedFetch, type Fault, type FaultInjector } from './fault.js'
import { fakeProgram, type FakeProgram, type RunScript } from './program.js'

export interface GitHubScript {
  /** The stdout of `gh <args>`. Default: empty. */
  run?: RunScript<GhRunOptions>
  /** The response to a request to GitHub, the relay or smee. Default: 404 `{}`. */
  fetch?: (url: string, init?: RequestInit) => Response | Promise<Response>
}

export interface FakeGitHub extends GitHubPort {
  readonly fault: FaultInjector
  readonly runs: string[][]
  /** The URL of every request, in order. */
  readonly fetches: string[]
}

const urlOf = (input: string | URL | Request): string => (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)

export function fakeGitHub(script: GitHubScript = {}, fault: Fault = 'up'): FakeGitHub {
  const program: FakeProgram = fakeProgram(
    script.run ?? (() => ''),
    {
      down: { message: 'Command failed: gh\nerror connecting to api.github.com', stderr: 'error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com', code: 1 },
      'rate-limited': { message: 'Command failed: gh\nHTTP 403: API rate limit exceeded', stderr: 'gh: API rate limit exceeded for user ID 1. (HTTP 403)', code: 1 },
    },
    fault,
  )
  const fetches: string[] = []
  const fetchInjector: FaultInjector = program.fault
  const doFetch: Fetch = async (input, init) => {
    fetches.push(urlOf(input))
    const v = await fetchInjector.verdict()
    if (v === 'down') throw refusedFetch('api.github.com:443')
    return httpAnswer(
      v,
      () => (script.fetch === undefined ? new Response('{}', { status: 404 }) : script.fetch(urlOf(input), init)),
      () => new Response('{"message":"API rate limit exceeded"}', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }),
    )
  }
  return { run: program.run, runSync: program.runSync, fetch: doFetch, fault: program.fault, runs: program.runs, fetches }
}
