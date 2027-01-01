// docketship#2762: the live check for the page's seven slow reads. It logs in with the owner's password the way the page's login form does (#3371: the form no longer takes the hub token), then times each read on the session cookie,
// five runs per path, the way a browser reads. A path passes when its slowest run is under the limit (300 ms). Exit 0 when every path passes, 1 when one does not, 2 on bad usage or a refused login.
//   DOCKETSHIP_HUB_PASSWORD=<password> node --experimental-strip-types scripts/probe-hub-read-latency.ts <hub-url> [--at <merge sha>] [--runs 5] [--limit-ms 300]
// The password comes from the environment and is never printed. The output line for each path names its five times; the closing line names the 1-minute load average, which the story wants above 4.
import { loadavg } from 'node:os'

export const PAGE_READS = ['/api/limits/providers', '/api/system/health', '/api/me/prefs', '/api/system/activity', '/api/views', '/api/me/viewer', '/api/system/updater'] as const

export interface ReadLatency {
  path: string
  status: number
  timesMs: number[]
  ok: boolean
}

export interface ProbeOptions {
  runs: number
  limitMs: number
  doFetch?: typeof fetch
}

/** POSTs the password to `/login` and returns the session cookie pair; throws when the hub answers anything but a redirect with a cookie. */
async function login(root: string, password: string, doFetch: typeof fetch): Promise<string> {
  const res = await doFetch(`${root}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: root }, body: new URLSearchParams({ password }) })
  const cookie = res.headers.get('set-cookie')?.split(';')[0] ?? ''
  if (cookie === '') throw new Error(`login to ${root} answered ${res.status} with no session cookie`)
  return cookie
}

export async function probeReadLatency(base: string, password: string, options: ProbeOptions): Promise<ReadLatency[]> {
  const doFetch = options.doFetch ?? fetch
  const root = base.replace(/\/+$/, '')
  const cookie = await login(root, password, doFetch)
  const results: ReadLatency[] = []
  for (const path of PAGE_READS) {
    const timesMs: number[] = []
    let status = 0
    for (let run = 0; run < options.runs; run += 1) {
      const started = performance.now()
      const res = await doFetch(`${root}${path}`, { headers: { cookie } })
      await res.arrayBuffer()
      timesMs.push(Math.round(performance.now() - started))
      status = res.status
    }
    results.push({ path, status, timesMs, ok: status === 200 && timesMs.every((ms) => ms < options.limitMs) })
  }
  return results
}

const flag = (args: string[], name: string, fallback: number): number => {
  const at = args.indexOf(name)
  return at === -1 ? fallback : Number(args[at + 1])
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const base = args[0]
  const password = process.env.DOCKETSHIP_HUB_PASSWORD
  if (base === undefined || base.startsWith('--') || password === undefined || password === '') {
    process.stderr.write('usage: DOCKETSHIP_HUB_PASSWORD=<password> probe-hub-read-latency.ts <hub-url> [--at <merge sha>] [--runs 5] [--limit-ms 300]\n')
    process.exit(2)
  }
  const runs = flag(args, '--runs', 5)
  const limitMs = flag(args, '--limit-ms', 300)
  const at = args.indexOf('--at')
  let results: ReadLatency[]
  try {
    results = await probeReadLatency(base, password, { runs, limitMs })
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(2)
  }
  const sha = at === -1 ? '' : `[${(args[at + 1] ?? '').slice(0, 7)}] `
  for (const r of results) process.stdout.write(`${sha}${r.ok ? 'PASS' : 'FAIL'}  ${r.status}  ${r.path}  ${r.timesMs.join(' ')} ms (limit ${limitMs})\n`)
  process.stdout.write(`${sha}1-minute load average ${(loadavg()[0] ?? 0).toFixed(2)}\n`)
  process.exit(results.every((r) => r.ok) ? 0 : 1)
}

if (import.meta.url === `file://${process.argv[1]}`) void main()
