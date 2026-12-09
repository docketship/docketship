import { z } from 'zod'

/** The class id and policy key that carried the owner's first name before #3361. A stored policy file or issue may still hold them. */
const OLD_OWNER_DONE_WHEN = 'james-done-when'

/** Reads the owner-only list of a stored `answer_pass`: `owner_only`, or the old key `james_only` when a policy file has not moved yet. The old class id `james-done-when` reads as `owner-done-when`. */
export function ownerOnlyOf(answerPass: { owner_only?: readonly string[] | undefined; james_only?: readonly string[] | undefined }): string[] | undefined {
  const list = answerPass.owner_only ?? answerPass.james_only
  return list?.map((entry) => (entry === OLD_OWNER_DONE_WHEN ? 'owner-done-when' : entry))
}

const OwnerList = z.array(z.string().min(1))
export const AnswerPassSchema = z
  .object({ owner_only: OwnerList.optional(), james_only: OwnerList.optional() })
  .strict()
  .refine((a) => (a.owner_only === undefined) !== (a.james_only === undefined), { message: 'set answer_pass.owner_only (answer_pass.james_only is the old spelling of the same key)' })
  .transform((a) => ({ owner_only: ownerOnlyOf(a) ?? [] }))
