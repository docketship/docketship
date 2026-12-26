// docketship#380: one reading of "this text names a merge hold". Pure.
const MERGE_HOLD = /\bmerge[\s_-]*hold/i

/** True when the text names a merge hold ("merge hold", "merge-hold", "merge_hold"): a PR the repo's `merge_hold` paths or a hold label keep with the owner. */
export const namesMergeHold = (text: string): boolean => MERGE_HOLD.test(text)
