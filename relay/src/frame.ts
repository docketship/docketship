// #359: the `delivery` frame the relay sends a bridge, live and on replay. It imports nothing from the Workers runtime,
// so tests/integration/relay.test.ts can run a stored row through it.

/** A live delivery; `pr` is absent when it names no pull request, `issue` and `updatedAt` when it names no issue. */
export interface Delivery {
  id: string
  repo: string
  event: string
  pr?: number
  issue?: number
  updatedAt?: string
  /** #1124: the minimal state patch the bridge applies without a `gh` read; absent when the event carries none. */
  state?: unknown
  /** STL-10b: who acted, from the payload's `sender`; absent when the payload names no sender login. */
  sender?: Sender
}

/** The GitHub account that caused an event. */
export interface Sender {
  login: string
  type: string
}

/** A logged delivery as SQLite returns it; a row logged before #359 has null `issue` and `updated_at`, and one before #1124 a null `state`. */
export interface LoggedDelivery {
  id: string
  repo: string
  event: string
  pr: number | null
  issue: number | null
  updated_at: string | null
  state: string | null
  /** STL-10b: JSON text of the sender; a row logged before STL-10b has null. */
  sender: string | null
}

/** A live `Delivery` and a replayed `LoggedDelivery` give the same frame; a null column sends no key. */
export function deliveryFrame(delivery: Delivery | LoggedDelivery): string {
  const issue = delivery.issue ?? undefined
  const updatedAt = 'updated_at' in delivery ? delivery.updated_at : delivery.updatedAt
  const state = 'state' in delivery ? parseState(delivery.state) : delivery.state
  const sender = 'sender' in delivery && typeof delivery.sender === 'string' ? parseState(delivery.sender) : delivery.sender
  return JSON.stringify({
    type: 'delivery',
    id: delivery.id,
    repo: delivery.repo,
    event: delivery.event,
    ...(delivery.pr === undefined || delivery.pr === null ? {} : { pr: delivery.pr }),
    ...(issue === undefined ? {} : { issue }),
    ...(updatedAt === undefined || updatedAt === null ? {} : { updatedAt }),
    ...(state === undefined || state === null ? {} : { state }),
    ...(sender === undefined || sender === null ? {} : { sender }),
  })
}

/** A stored patch (JSON text) as an object; an old or corrupt row sends no state, so the bridge reads GitHub. */
function parseState(state: unknown): unknown {
  if (typeof state !== 'string') return state
  try {
    return JSON.parse(state) as unknown
  } catch {
    return undefined
  }
}
