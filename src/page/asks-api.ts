// docketship#2958: the shapes of the hub's `asks` service (`GET /api/asks`, `POST /api/asks/{threadId}:answer`) and the `threads/{id}:open` verb behind Open in T3. The home stopped showing ask cards on 2026-11-16 (the one-at-a-time review at /needs holds the decisions); `AsksPanel` and `docketship drive snapshot` still read these shapes.
// No zod or node imports here: `main.tsx` bundles this module for the browser.
import type { Ask } from '../core/ask.js'

/** One open typed ask, as `GET /api/asks` lists it. */
export interface AskCardData {
  threadId: string
  repo: string
  ask: Ask
  /** Stories the answer frees; the queue is sorted by it, most first. */
  frees: number
  askedAt: string
  /** docketship#2997: a question with no typed block that the answer pass left to the owner. `ask` holds the question text and no options. */
  untyped?: true
  /** docketship#3446: the thread is parked; its run was interrupted after the question waited past `parkAfterMinutes`, and an answer resumes the session. */
  parked?: true
}

/** What the hub answers an option press with. `delivered: 'message'` (docketship#3453): the thread's question had closed, so the hub sent the text as a message. */
export interface AskAnswerResult {
  delivered?: 'message'
}
