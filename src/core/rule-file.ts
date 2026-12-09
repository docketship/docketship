// docketship#4075 (reqts/lessons.md § Rules and AGENTS.md): the `.claude/rules/<slug>.md` file a promoted lesson becomes. Pure. The page bundle imports this file, so it imports nothing.

/** The longest slug a rule file takes; a longer title is cut at a word boundary. */
const SLUG_MAX = 60

/** The title in lower case with each run of other characters as one `-`; `lesson` for a title with no letter or digit. */
function ruleSlug(title: string): string {
  const full = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  const cut = full.length <= SLUG_MAX ? full : full.slice(0, SLUG_MAX + 1).replace(/-[^-]*$/, '').slice(0, SLUG_MAX)
  return cut === '' ? 'lesson' : cut
}

/** The rule's path in the repo. `suffix` names the file when another rule already holds the plain slug. */
export function rulePathOf(title: string, suffix?: string): string {
  return `.claude/rules/${ruleSlug(title)}${suffix === undefined ? '' : `-${suffix.toLowerCase()}`}.md`
}

/** The branch a lesson's rule PR comes from, whoever opens it: the hub's Promote and a promote thread (docketship#4855). The hub finds a thread's PR by it. */
export function ruleBranchOf(title: string, id: string): string {
  return `lesson/${ruleSlug(title)}-${id.toLowerCase()}`
}

/** The rule's text: `paths:` frontmatter with the lesson's globs, then the lesson. A lesson with no glob has no frontmatter, so the rule applies to every file. */
export function ruleText(lesson: { text: string; paths: readonly string[] }): string {
  const frontmatter = lesson.paths.length === 0 ? '' : `---\npaths:\n${lesson.paths.map((glob) => `  - ${JSON.stringify(glob)}`).join('\n')}\n---\n\n`
  return `${frontmatter}${lesson.text.trim()}\n`
}
