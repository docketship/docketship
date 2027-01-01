// docketship#2233: the pre-merge probe for the page's write verbs. Run it against a hub URL with the hub token:
//   node --experimental-strip-types scripts/probe-hub-writes.ts <hub-url> <token> [<page-origin>]
// No call carries a valid write. The hub's command gate answers 403 before it parses a body or reads a row, so a call that reaches the service proves the gate is open.
// A class passes when its call answers anything but 403, 401 or a 5xx (503 means the hub has no wiring for the class). With a page origin the probe also sends the
// CORS preflights the page's POST and PATCH need. Exit 0 when every call passes, 1 otherwise.
//
// One call per class, and what a correctly configured hub (commands on, a shared store, a resolved viewer) answers:
//   seen (find)       GET   /api/rows/seen                                                  200 with the hub viewer's login (`local` when the hub has no viewer); the probe uses that login below
//   thread control    POST  /api/rows/story:docketship-probe/none#2147483647:stop      404 (no such row)
//   ledger and queue  POST  /api/rows/story:docketship-probe/none#2147483647:snooze    404
//   GitHub writes     POST  /api/rows/story:docketship-probe/none#2147483647:close     404
//   launch            POST  /api/rows/story:docketship-probe/none#2147483647:start     404
//   restore, retire   POST  /api/rows/story:docketship-probe/none#2147483647:retire    404
//   bindings          POST  /api/rows/bindings {}                                        400 (missing threadId and subject)
//   marker writes     POST  /api/rows/story:docketship-probe/none#2147483647/log {}    400 (missing status and outcome)
//   seen (patch)      PATCH /api/rows/seen/<the viewer's login> {}                          400 (the viewer owns the record; the empty body is refused). Any other login would answer 403
//   seen (read)       GET   /api/rows/seen/<the viewer's login>                             200 with the record
//   CORS (optional)   OPTIONS /api/rows/<id>:snooze for POST, /api/rows/seen/<login> for PATCH, with Origin: <page-origin>  204 naming the method and the origin
const ROW = encodeURIComponent('story:docketship-probe/none#2147483647')

export interface ProbeCall {
  name: string
  method: string
  path: string
  body?: unknown
  headers?: Record<string, string>
  /** For a CORS call: the method the preflight asks for. */
  corsMethod?: string
}

export interface ProbeResult {
  name: string
  status: number | 'unreachable'
  ok: boolean
  note: string
}

export const probeCalls = (login: string, origin?: string): ProbeCall[] => [
  { name: 'thread control (stop)', method: 'POST', path: `/api/rows/${ROW}:stop`, body: {} },
  { name: 'ledger and queue (snooze)', method: 'POST', path: `/api/rows/${ROW}:snooze`, body: {} },
  { name: 'GitHub writes (close)', method: 'POST', path: `/api/rows/${ROW}:close`, body: {} },
  { name: 'launch (start)', method: 'POST', path: `/api/rows/${ROW}:start`, body: {} },
  { name: 'restore and retire (retire)', method: 'POST', path: `/api/rows/${ROW}:retire`, body: {} },
  { name: 'bindings', method: 'POST', path: '/api/rows/bindings', body: {} },
  { name: 'marker writes (row log)', method: 'POST', path: `/api/rows/${ROW}/log`, body: {} },
  { name: 'seen (patch)', method: 'PATCH', path: `/api/rows/seen/${encodeURIComponent(login)}`, body: {} },
  { name: 'seen (read)', method: 'GET', path: `/api/rows/seen/${encodeURIComponent(login)}` },
  ...(origin === undefined
    ? []
    : [
        { name: 'CORS preflight for POST', method: 'OPTIONS', path: `/api/rows/${ROW}:snooze`, corsMethod: 'POST', headers: { origin } },
        { name: 'CORS preflight for PATCH', method: 'OPTIONS', path: `/api/rows/seen/${encodeURIComponent(login)}`, corsMethod: 'PATCH', headers: { origin } },
      ]),
]

export async function probeHub(base: string, token: string, origin?: string, doFetch: typeof fetch = fetch): Promise<ProbeResult[]> {
  const root = base.replace(/\/+$/, '')
  const results: ProbeResult[] = []
  // The seen record belongs to the hub's viewer, so the probe asks the hub who that is before it patches.
  let login = 'local'
  try {
    const found = await doFetch(`${root}/api/rows/seen`, { headers: { authorization: `Bearer ${token}` } })
    const body: unknown = await found.json().catch(() => null)
    if (found.ok && typeof body === 'object' && body !== null && 'login' in body && typeof body.login === 'string') login = body.login
    results.push({ name: 'seen (find)', status: found.status, ok: found.ok, note: found.ok ? `viewer ${login}` : found.status === 403 || found.status === 401 ? 'the hub refuses the token' : 'the hub has no shared store for the seen record' })
  } catch (error) {
    results.push({ name: 'seen (find)', status: 'unreachable', ok: false, note: error instanceof Error ? error.message : String(error) })
  }
  for (const call of probeCalls(login, origin)) {
    const headers: Record<string, string> = { ...(call.corsMethod === undefined ? { authorization: `Bearer ${token}` } : { 'access-control-request-method': call.corsMethod, 'access-control-request-headers': 'authorization,content-type' }), ...call.headers }
    if (call.body !== undefined) headers['content-type'] = 'application/json'
    try {
      const res = await doFetch(`${root}${call.path}`, { method: call.method, headers, ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }) })
      if (call.corsMethod !== undefined) {
        const allowed = res.headers.get('access-control-allow-methods') ?? ''
        const ok = res.status < 300 && allowed.includes(call.corsMethod) && res.headers.get('access-control-allow-origin') === origin
        results.push({ name: call.name, status: res.status, ok, note: ok ? 'allowed' : `allow-methods "${allowed}"` })
      } else {
        const ok = res.status !== 403 && res.status !== 401 && res.status < 500
        results.push({ name: call.name, status: res.status, ok, note: ok ? 'reached the service' : res.status === 403 ? 'the hub runs without --allow-commands' : res.status === 401 ? 'the token is refused' : 'the hub has no wiring for this class' })
      }
    } catch (error) {
      results.push({ name: call.name, status: 'unreachable', ok: false, note: error instanceof Error ? error.message : String(error) })
    }
  }
  return results
}

async function main(): Promise<void> {
  const [base, token, origin] = process.argv.slice(2)
  if (base === undefined || token === undefined) {
    process.stderr.write('usage: probe-hub-writes.ts <hub-url> <token> [<page-origin>]\n')
    process.exit(2)
  }
  const results = await probeHub(base, token, origin)
  for (const r of results) process.stdout.write(`${r.ok ? 'PASS' : 'FAIL'}  ${r.status}  ${r.name}  ${r.note}\n`)
  process.exit(results.every((r) => r.ok) ? 0 : 1)
}

if (import.meta.url === `file://${process.argv[1]}`) void main()
