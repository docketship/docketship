import { FULL_PROFILE, type ProviderProfile } from '../../src/core/provider-profile.js'
import { renderRule, ruleFiles } from '../../src/templates/templates.js'

/**
 * docketship#4271: a brief names its trigger-only rules by path, so a test that reads rule text from a brief reads the rule files too.
 * `ruleTexts` is every file under `src/templates/rules/` rendered for a thread, joined; `withRules(text)` is `text` followed by them.
 */
export function ruleTexts(autostart = false, profile: ProviderProfile = FULL_PROFILE): string {
  return ruleFiles().map((file) => renderRule(file, autostart, profile)).join('\n\n')
}

export const withRules = (text: string, autostart = false, profile: ProviderProfile = FULL_PROFILE): string => `${text}\n\n${ruleTexts(autostart, profile)}`

/** `briefs` with the rule files appended to each brief that carries a pointer block. */
export function withPointedRules(briefs: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(briefs).map(([name, text]) => [name, /trigger rules \(/i.test(text) ? withRules(text) : text]))
}
