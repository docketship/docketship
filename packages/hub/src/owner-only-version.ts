// reqts/owner-only-rule-version.md: the hub's version of a repo's owner-only rules. The template text is read here because `src/core` reads no file.
import { OWNER_ONLY_DEFAULT, ownerOnlyVersion } from '../../../src/core/answer-pass.ts'
import { renderTemplate } from '../../../src/templates/templates.ts'

let ruleText: string | undefined

/** The version of `list` (undefined: the default list) with the packaged `_owner-only.md` text. */
export function ruleVersionOf(list: readonly string[] | undefined): string {
  ruleText ??= renderTemplate('_owner-only', {}).trimEnd()
  return ownerOnlyVersion(list ?? OWNER_ONLY_DEFAULT, ruleText)
}
