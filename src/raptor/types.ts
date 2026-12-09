import { z } from 'zod'

// reqts/raptor-review.md, `candidate-finder`: the module boundary between the script that finds candidates and whatever reads them.

const DeletionCandidateSchema = z.object({
  kind: z.literal('dead-export'),
  path: z.string(),
  symbol: z.string(),
  score: z.number().int(),
  /** True when a file under `tests/` names the symbol. */
  testsMention: z.boolean(),
  /** The oldest commit in `git log -S<symbol>` for the path, or null when git lists none. */
  addedBy: z.string().nullable(),
})
export type DeletionCandidate = z.infer<typeof DeletionCandidateSchema>

export const CandidateReportSchema = z.object({
  base: z.string(),
  head: z.string(),
  files: z.number().int(),
  added: z.number().int(),
  deleted: z.number().int(),
  candidates: z.array(DeletionCandidateSchema),
})
export type CandidateReport = z.infer<typeof CandidateReportSchema>
