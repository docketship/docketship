// LIVE-1a (#120): GitHub webhook deliveries as a server input. A delivery names the repo that changed, and (#312) the
// issues and the PR it names; the reader marks those keys dirty and reads them (#896: a burst costs a leading and a trailing read).
// The source is an interface; the relay (LIVE-3) implements it and tests use a fake.

/** One webhook delivery: `id` is its `X-GitHub-Delivery` header, `repo` its `owner/repo`, `pr` the one PR it names (absent when it names none or several). */
export interface Delivery {
  id: string
  repo: string
  pr?: number
  /** #312: the one issue the payload names and its `updated_at`; absent when the payload names none. */
  issue?: number
  updatedAt?: string
  /** #312: other issues the payload names (a blocking issue, a parent, a sub-issue), each with its own repo. */
  related?: Array<{ repo: string; number: number }>
  /** #1124: the event name (`issues`, `pull_request`, ...); absent from an older relay. */
  event?: string
  /** #1124: the state patch the event carries, applied without a `gh` read; absent when the event carries none. */
  state?: unknown
  /** STL-10b: the GitHub account that acted; absent from an older relay. */
  sender?: { login: string; type: string }
}

export interface DeliverySink {
  /** The repos the source now covers, replacing the last set it sent; `[]` when it disconnects, with the `reason` its log names (docketship#5123). */
  connected(repos: readonly string[], info?: { reason?: string }): void
  delivery(delivery: Delivery): void
}

export interface DeliverySource {
  /** Starts sending to `sink`; the returned function stops it. */
  connect(sink: DeliverySink): () => void
}
