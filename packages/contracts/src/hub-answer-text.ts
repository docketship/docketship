// docketship#315: the opening words of the two notes the hub's answer pass appends to an answer it gives a thread (packages/hub/src/answer-pass.ts). T3 stores a resolved question's
// answers as text with no responder, so the agent reads these words to tell a hub answer from the owner's.

/** The note on a recommended option the hub applied as the answer. */
export const HUB_APPLIED_MARK = '(Applied by the hub:'
/** The note on an answer the answer pass wrote from the story, its PRs and the repo. */
export const HUB_ANSWERED_MARK = '(Answered by the answer pass'
/** Every note an answer from the hub carries. */
export const HUB_ANSWER_MARKS: readonly string[] = [HUB_APPLIED_MARK, HUB_ANSWERED_MARK]
