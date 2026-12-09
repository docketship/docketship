// #1069: the page's adapter. The page bundle runs in the browser and cannot load the Node ports (`src/adapters/node.ts`), so its
// clock and its HTTP to its own bridge live here.

/** Epoch milliseconds. */
export const browserNow = (): number => Date.now()

/** One finished `browserFetch`: the request (path without its query, `X-Request-Id` or null), how it ended and how long it took. `error` is null when an answer arrived. */
export interface FetchObservation {
  method: string
  path: string
  requestId: string | null
  status: number | null
  ms: number
  error: string | null
}

let observer: ((observation: FetchObservation) => void) | undefined

/** Registers the one function that sees every `browserFetch` (the page's event log, `picker-log.ts`). */
export function observeFetch(next: ((observation: FetchObservation) => void) | undefined): void {
  observer = next
}

function describeRequest(input: string | URL | Request, init?: RequestInit): Pick<FetchObservation, 'method' | 'path' | 'requestId'> {
  try {
    const url = new URL(input instanceof Request ? input.url : String(input), 'http://page.invalid')
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    return { method: (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase(), path: url.pathname, requestId: headers.get('x-request-id') }
  } catch {
    return { method: 'GET', path: String(input), requestId: null }
  }
}

/** The page's HTTP to its own bridge. Read at call time, so a test's stubbed global `fetch` still reaches it. */
export async function browserFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  if (observer === undefined) return fetch(input, init)
  const started = Date.now()
  const request = describeRequest(input, init)
  try {
    const res = await fetch(input, init)
    observer({ ...request, status: res.status, ms: Date.now() - started, error: null })
    return res
  } catch (error) {
    observer({ ...request, status: null, ms: Date.now() - started, error: error instanceof Error ? error.message : String(error) })
    throw error
  }
}
