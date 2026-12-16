// REGEX-246: the corpus for src/core/legacy-ask-gate-patterns.ts, which scripts/lint-regex-baseline.json allowlists. Each pattern must match the wording its deny rule targets and must not match a look-alike.
import { describe, expect, it } from 'vitest'
import { MAIN_BRANCH, PREVIEW_REF, REFERS_ABOVE, SECRET_ASK, TIER0, TIER2_TRIGGER, TMP_PATH } from '../../../src/core/legacy-ask-gate-patterns.js'

const anyOf = (patterns: readonly RegExp[], text: string): boolean => patterns.some((p) => p.test(text))

describe('positive: wording each pattern targets', () => {
  const MATCHES: ReadonlyArray<readonly [string, RegExp, string]> = [
    ['PREVIEW_REF reads a URL', PREVIEW_REF, 'Read https://example.dev/page first'],
    ['PREVIEW_REF reads a file path with an extension', PREVIEW_REF, 'The draft is at docs/plan.md'],
    ['REFERS_ABOVE reads "above"', REFERS_ABOVE, 'Use the text above?'],
    ['REFERS_ABOVE reads "the draft"', REFERS_ABOVE, 'Send the draft?'],
    ['TMP_PATH reads a path under /tmp', TMP_PATH, 'Open /tmp/out.txt'],
    ['TMP_PATH reads a path under /private/tmp', TMP_PATH, 'See "/private/tmp/out.txt"'],
    ['SECRET_ASK reads a request to paste a key', SECRET_ASK, 'Paste the API key here?'],
    ['SECRET_ASK reads a token with a value to paste', SECRET_ASK, 'What is the token value?'],
    ['TIER2_TRIGGER reads force-push', TIER2_TRIGGER, 'Force-push the branch?'],
    ['TIER2_TRIGGER reads billing', TIER2_TRIGGER, 'Change the billing plan?'],
    ['MAIN_BRANCH reads a merge into main', MAIN_BRANCH, 'Merge into main now?'],
    ['MAIN_BRANCH reads `main`', MAIN_BRANCH, 'Is `main` green?'],
  ]
  for (const [title, pattern, text] of MATCHES) it(title, () => expect(pattern.test(text)).toBe(true))

  it('TIER0 reads a docker start, a /record, a label change and a confirm-guess', () => {
    for (const text of ['Start docker first?', 'Run /record now', 'Add the label ready?', 'Confirm this guess?']) expect(anyOf(TIER0, text), text).toBe(true)
  })
})

describe('negative: look-alikes the patterns leave alone', () => {
  const MISSES: ReadonlyArray<readonly [string, RegExp, string]> = [
    ['PREVIEW_REF leaves plain prose', PREVIEW_REF, 'Should the build pin the image?'],
    ['REFERS_ABOVE leaves a question that names its subject', REFERS_ABOVE, 'Should the client retry three times?'],
    ['TMP_PATH leaves /var/tmp', TMP_PATH, 'Open /var/tmp/out.txt'],
    ['SECRET_ASK leaves a question about key format', SECRET_ASK, 'Which key format do we use?'],
    ['TIER2_TRIGGER leaves a plain push', TIER2_TRIGGER, 'Push the branch?'],
    ['MAIN_BRANCH leaves "main idea"', MAIN_BRANCH, 'Is the main idea clear?'],
  ]
  for (const [title, pattern, text] of MISSES) it(title, () => expect(pattern.test(text)).toBe(false))

  it('TIER0 leaves a docker image question', () => {
    expect(anyOf(TIER0, 'Which docker image tag should the build use?')).toBe(false)
  })
})
