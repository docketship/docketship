// docketship#4086: the check contexts the merge batch last read on a batch's candidate, for the picker's lane card. The batch lane reads a candidate's checks only when a delivery names its sha, once after a
// restart, and at its deadline, so this holds what those reads saw and the card makes no GitHub call of its own. Memory only: a restart empties it, and the batch's own post-restart read fills it again.
import type { CandidateContext } from '../../../src/core/batch-lane.ts'

interface Read {
  sha: string
  contexts: readonly CandidateContext[]
}

export interface BatchCheckProgress {
  /** The lane read `contexts` on `sha`, the candidate of batch `batchId`. */
  note(batchId: string, sha: string, contexts: readonly CandidateContext[]): void
  /** The contexts of the newest read of batch `batchId` at `sha`; undefined when it read none at that sha (a push or a new candidate gives a new sha). */
  get(batchId: string, sha: string): readonly CandidateContext[] | undefined
  /** The batch ended: its read is spent. */
  forget(batchId: string): void
}

export function createBatchCheckProgress(): BatchCheckProgress {
  const reads = new Map<string, Read>()
  return {
    note: (batchId, sha, contexts) => void reads.set(batchId, { sha, contexts }),
    get: (batchId, sha) => {
      const read = reads.get(batchId)
      return read?.sha === sha ? read.contexts : undefined
    },
    forget: (batchId) => void reads.delete(batchId),
  }
}
