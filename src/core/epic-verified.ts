// docketship#4857: the line a verify thread ends a passing run on, as `src/templates/verify-issue-auto.md` writes it after `WAITING ON OWNER: `.
// The second form is the one the brief wrote before docketship#4857; #4614 and #4624 held cards on it.

const PASSED = /^(?:epic verification passed\b|review the epic verification and decide whether to close it\b)/i

/** True for the text of a `WAITING ON OWNER:` line that reports a passed epic verification. */
export const reportsPassedVerification = (waitText: string): boolean => PASSED.test(waitText.trim())
