/**
 * The re-read found a reason not to merge; the route answers 409 and the page shows `message` in its toast. `retryable` marks a
 * refusal GitHub clears on its own (mergeability not computed yet, checks re-queued): the auto-merge rule does not spend the sha on it.
 * `offerNext` marks a refusal that may last: the merge lane offers the repo's next candidate in the same pass.
 * `updated` (docketship#5280) marks the lane's refusal after GitHub accepted an `update-branch`: the hub records it, and the lane offers no other PR of the base while the new head runs checks.
 */
export class MergeRefusedError extends Error {
  readonly retryable: boolean
  readonly offerNext: boolean
  readonly updated: boolean
  constructor(message: string, options: { retryable?: boolean; offerNext?: boolean; updated?: boolean } = {}) {
    super(message)
    this.retryable = options.retryable === true
    this.offerNext = options.offerNext === true
    this.updated = options.updated === true
  }
}
