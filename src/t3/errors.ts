/**
 * How far a failed T3 call got (reqts/row-lifecycle.md §5.2): `rejected` means T3 answered with a failure, so a retry needs a new
 * command id; `unreachable` means the command never left this machine; absent means the outcome is unknown (a timeout, a dropped socket).
 */
export type T3Outcome = 'rejected' | 'unreachable'

export class T3Error extends Error {
  override name = 'T3Error'
  readonly outcome: T3Outcome | undefined
  /** #1651: the HTTP status of a refused request; absent for an unreachable T3 or a body that failed its schema. */
  readonly status: number | undefined

  constructor(message: string, options?: ErrorOptions & { outcome?: T3Outcome; status?: number }) {
    super(message, options)
    this.outcome = options?.outcome
    this.status = options?.status
  }
}

/**
 * docketship#1004: T3 resolves a provider instance's enabled state per project. A launch refused for that reason names the
 * instance in `Provider instance "<id>" is disabled for project <projectId>.`; returns the id, `''` when the message is that
 * refusal but names no quoted id, and null for any other failure.
 */
const DISABLED_PROVIDER = /provider instance\b[^\n]*?\bis disabled/i
const DISABLED_INSTANCE = /provider instance\s+"([^"]+)"\s+is disabled/i

export function disabledProviderInstance(message: string): string | null {
  if (!DISABLED_PROVIDER.test(message)) return null
  return DISABLED_INSTANCE.exec(message)?.[1] ?? ''
}

export class ProtocolMismatchError extends T3Error {
  override name = 'ProtocolMismatchError'

  constructor(
    readonly expected: number,
    readonly actual: number,
  ) {
    super(
      `T3 server speaks orchestration protocol ${actual}; this bridge speaks ${expected}. Update docketship or pin T3 to a matching release.`,
    )
  }
}
