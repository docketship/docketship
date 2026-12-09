// docketship#3422: `docketship skills install` links the shipped skills into `~/.claude/skills`.
// It prints every path first and asks before it writes. A second run changes nothing, and a path that already holds something else stops the run: docketship removes nothing it did not add.
// A manifest records what the install wrote, so `docketship uninstall` lists and removes those paths. Every outside effect is injected; `src/adapters/skills-install-live.ts` supplies the real ones.
import { join } from 'node:path'
import { z } from 'zod'
import type { HooksDeps } from '../hooks/install.js'
import { AGENT_INSTRUCTIONS_BODY, upsertManagedBlock } from './claude-instructions.js'

/** The skills docketship ships (`skills/`). */
export const SHIPPED_SKILLS = ['docketship']
/** Skills an older docketship shipped. An install removes the links it recorded for them, and an uninstall removes whatever of them is still there. */
export const LEGACY_SKILLS = ['docketship-issue-loop', 'docketship-conductor']

const USAGE = 'skills install [--dry-run] [--yes] | skills instructions'

export type SkillsDeps = Pick<HooksDeps, 'home' | 'packageRoot' | 'readText' | 'writeText' | 'removeFile' | 'fileExists' | 'linkState' | 'makeLink' | 'interactive' | 'confirm' | 'out' | 'err'> & {
  /** Where the install records what it wrote, so the uninstall removes exactly that. */
  manifestPath: string
}

const ManifestSchema = z.object({
  version: z.literal(1),
  /** Skill links: the path under `~/.claude/skills` and the package directory it points to. */
  links: z.array(z.object({ path: z.string(), target: z.string() })),
  /** Command copies an older install wrote (the `--with-commands` flag is gone): the path under `~/.claude/commands` and the sha256 of the text written. `docketship uninstall` still removes them. */
  commands: z.array(z.object({ path: z.string(), sha256: z.string() })),
})
type SkillsManifest = z.infer<typeof ManifestSchema>

export function readSkillsManifest(readText: (path: string) => string | undefined, manifestPath: string): SkillsManifest | undefined {
  const text = readText(manifestPath)
  if (text === undefined) return undefined
  try {
    const parsed = ManifestSchema.safeParse(JSON.parse(text))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

interface Flags {
  dryRun: boolean
  yes: boolean
}

function parseFlags(args: string[]): Flags | undefined {
  const flags: Flags = { dryRun: false, yes: false }
  for (const arg of args) {
    if (arg === '--dry-run') flags.dryRun = true
    else if (arg === '--yes') flags.yes = true
    else return undefined
  }
  return flags
}

interface LinkStep {
  path: string
  target: string
}

async function install(args: string[], deps: SkillsDeps): Promise<number> {
  const flags = parseFlags(args)
  if (flags === undefined) {
    deps.err(`usage: docketship ${USAGE}`)
    return 2
  }
  const links: LinkStep[] = []
  const legacyLinks: string[] = []
  let linked = 0
  // docketship#5178: a link this install recorded may point at an older copy of the package (setup's fixed copy moved to a newer version, or npm pruned the npx folder); it is docketship's to repoint.
  const recorded = new Set((readSkillsManifest(deps.readText, deps.manifestPath)?.links ?? []).map((link) => link.path))
  const relinks = new Set<string>()
  for (const name of SHIPPED_SKILLS) {
    const target = join(deps.packageRoot, 'skills', name)
    const path = join(deps.home, '.claude', 'skills', name)
    if (!deps.fileExists(join(target, 'SKILL.md'))) {
      deps.err(`This docketship package has no ${target}/SKILL.md, so ${name} cannot be linked.`)
      return 1
    }
    const state = deps.linkState(path)
    if (state.kind === 'symlink' && state.target !== target && recorded.has(path)) {
      links.push({ path, target })
      relinks.add(path)
      continue
    }
    if (state.kind === 'other' || (state.kind === 'symlink' && state.target !== target)) {
      deps.err(`${path} already exists and is not a link to ${target}. Docketship removes nothing it did not add: move it aside, then run this again.`)
      return 1
    }
    if (state.kind === 'none') links.push({ path, target })
    else linked++
  }
  // An older install linked docketship-issue-loop and docketship-conductor; the one `docketship` skill replaces them. Only a link the manifest recorded is docketship's to remove.
  const legacyPaths = new Set(LEGACY_SKILLS.map((name) => join(deps.home, '.claude', 'skills', name)))
  for (const path of legacyPaths) {
    if (recorded.has(path) && deps.linkState(path).kind === 'symlink') legacyLinks.push(path)
  }
  const claudeMdPath = join(deps.home, '.claude', 'CLAUDE.md')
  const claudeMd = upsertManagedBlock(deps.readText(claudeMdPath))
  if (links.length === 0 && legacyLinks.length === 0 && !claudeMd.changed) {
    deps.out(`The docketship skills are already installed (${linked} links). Nothing changed.`)
    return 0
  }

  for (const link of links) deps.out(`${relinks.has(link.path) ? 'Relink' : 'Link'} ${link.path} -> ${link.target}`)
  for (const path of legacyLinks) deps.out(`Remove legacy link ${path}`)
  if (claudeMd.changed) deps.out(`Update ${claudeMdPath} (docketship instructions)`)
  if (flags.dryRun) {
    deps.out('Dry run: nothing was changed.')
    return 0
  }
  if (!flags.yes) {
    if (!deps.interactive) {
      deps.err('This is not a terminal, so docketship cannot ask. Re-run with --yes to apply the changes above.')
      return 1
    }
    if (!(await deps.confirm('Write these changes?'))) {
      deps.out('Nothing was changed.')
      return 0
    }
  }

  for (const link of links) {
    if (relinks.has(link.path)) deps.removeFile(link.path)
    deps.makeLink(link.target, link.path)
  }
  for (const path of legacyLinks) deps.removeFile(path)
  if (claudeMd.changed) deps.writeText(claudeMdPath, claudeMd.next)
  const previous = readSkillsManifest(deps.readText, deps.manifestPath)
  const record: SkillsManifest = {
    version: 1,
    links: [...(previous?.links ?? []).filter((old) => !links.some((link) => link.path === old.path) && !legacyPaths.has(old.path)), ...links],
    commands: previous?.commands ?? [],
  }
  deps.writeText(deps.manifestPath, `${JSON.stringify(record, null, 2)}\n`)
  deps.out(`Installed ${links.length} skill ${links.length === 1 ? 'link' : 'links'}${legacyLinks.length === 0 ? '' : `, removed ${legacyLinks.length} legacy ${legacyLinks.length === 1 ? 'link' : 'links'}`}${claudeMd.changed ? `, updated ${claudeMdPath}` : ''}. \`docketship uninstall\` removes exactly these.`)
  if (links.length > 0 && deps.packageRoot.includes('/_npx/')) deps.out("The links point into npm's npx cache, which npm may delete. For a copy that stays, run npm install -g docketship first, then docketship skills install.")
  return 0
}

/** docketship#5178: `skills install` as setup runs it: 0 only when the skill links are in place, so a no to the question answers 1 (`skillsMain` answers 0 there). */
export async function installSkillsForSetup(yes: boolean, deps: SkillsDeps): Promise<number> {
  let declined = false
  const confirm = async (question: string): Promise<boolean> => {
    const answer = await deps.confirm(question)
    declined = !answer
    return answer
  }
  const code = await install(yes ? ['--yes'] : [], { ...deps, confirm })
  return code === 0 && declined ? 1 : code
}

/** `docketship skills install`; the exit code is 0 when the run finished or the answer was no. */
export async function skillsMain(argv: string[], deps: SkillsDeps): Promise<number> {
  const [verb, ...rest] = argv
  if (verb === 'install') return install(rest, deps)
  if (verb === 'instructions' && rest.length === 0) {
    deps.out(AGENT_INSTRUCTIONS_BODY)
    return 0
  }
  deps.err(`usage: docketship ${USAGE}`)
  return 2
}
