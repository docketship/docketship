import type { ERROR_CODES } from '@docketship/contracts'

type ErrorCode = (typeof ERROR_CODES)[number]

/** A command that failed with a code from the link contract. */
export class CommandError extends Error {
  override name = 'CommandError'
  constructor(readonly code: ErrorCode, message: string, readonly outcome?: 'rejected' | 'unreachable' | 'unknown') {
    super(message)
  }
}
