// docketship#200: the Messages API call that writes a card's reason and After this sentence (`src/core/card-reason.ts`). Claude Haiku answers through `@anthropic-ai/sdk`; no raw fetch.
import Anthropic from '@anthropic-ai/sdk'
import type { CardReasonRequest } from '../core/card-reason.ts'

/** The slice of the SDK client the call uses, so a test passes a fake. */
export interface MessagesClient<Body = CardReasonRequest> {
  messages: { create: (body: Body) => Promise<unknown> }
}

/**
 * The call the hub injects as `cardReason` and `cardExtract`. The key is read on every call (`apiKeyOf`), so a key added to the env file takes effect with no restart; a missing key throws `ANTHROPIC_API_KEY is unset`.
 * The reply is a non-streaming message; a typed API error (a status, a connection failure, a timeout) rejects with a message naming its class and status.
 */
export function createCardReasonCall<Body = CardReasonRequest>(apiKeyOf: () => string | undefined, makeClient: (apiKey: string) => MessagesClient<Body> = (apiKey) => new Anthropic({ apiKey }) as unknown as MessagesClient<Body>): (body: Body) => Promise<unknown> {
  return async (body) => {
    const apiKey = apiKeyOf()
    if (apiKey === undefined || apiKey === '') throw new Error('ANTHROPIC_API_KEY is unset')
    try {
      return await makeClient(apiKey).messages.create(body)
    } catch (error) {
      if (error instanceof Anthropic.APIConnectionTimeoutError) throw new Error('Claude timed out')
      if (error instanceof Anthropic.APIConnectionError) throw new Error('Claude could not be reached')
      if (error instanceof Anthropic.APIError) throw new Error(`Claude answered ${error.status ?? 'with an error'} (${error.name})`)
      throw error
    }
  }
}
