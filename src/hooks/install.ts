// docketship#3306: `docketship hooks install` and `docketship hooks uninstall`. The install prints the diff to the Claude settings file and asks before it writes; it adds docketship's own entries and removes nothing.
// The uninstall removes exactly what the install added (a manifest records it), and restores the settings file's original bytes while the file still holds what the install wrote.
// Every outside effect is injected; `src/adapters/hooks-install-live.ts` supplies the real ones.
import { basename, join } from 'node:path'
import { z } from 'zod'
import { newestFixedPackageRoot, type FixedInstallStore } from '../onboard/fixed-install.js'
import { planHooksInstall, planHooksUninstall, sha256, unifiedDiff, type HookEntry } from '../core/hooks-settings.js'

type HookName = 'goal-stop-cap' | 'ask-gate' | 'gh-app-write'

const HOOKS: Record<HookName, { event: string; matcher?: string }> = {
  'goal-stop-cap': { event: 'Stop' },
  'ask-gate': { event: 'PreToolUse', matcher: 'AskUserQuestion' },
  'gh-app-write': { event: 'PreToolUse', matcher: 'Bash' },
}
const HOOK_NAMES = Object.keys(HOOKS) as HookName[]
const HOOK_TIMEOUT_SECONDS = 15
/** The path segment npm's npx cache puts in every package it runs (`src/onboard/fixed-install.ts`). */
const NPX_SEGMENT = '/_npx/'
const USAGE = 'hooks install [--with-ask-gate] [--dry-run] [--yes] | hooks uninstall [--dry-run] [--yes]'

/** What a link on disk is: absent, a symlink to `target`, or something else (a file or directory). */
export type LinkState = { kind: 'none' } | { kind: 'symlink'; target: string } | { kind: 'other' }

export interface HooksDeps {
  home: string
  settingsPath: string
  hooksDir: string
  /** Where the install records what it added, so the uninstall removes exactly that. */
  manifestPath: string
  /** The installed docketship package: its `hooks/` directory holds the shims the links point at. */
  packageRoot: string
  /** docketship#5206: the folder `setup` copies npx-run docketship into; a `hooks install` run from npm's npx cache links into the newest copy there. */
  fixedInstall: FixedInstallStore
  now(): Date
  readText(path: string): string | undefined
  /** Writes `text`, creating the directory first. */
  writeText(path: string, text: string): void
  removeFile(path: string): void
  fileExists(path: string): boolean
  linkState(path: string): LinkState
  makeLink(target: string, path: string): void
  /** True when stdin and stdout are a terminal, so a question can be answered. */
  interactive: boolean
  confirm(question: string): Promise<boolean>
  out(line: string): void
  err(line: string): void
}

const EntrySchema = z.object({ event: z.string(), matcher: z.string().optional(), command: z.string(), timeout: z.number() })
const ManifestSchema = z.object({
  version: z.literal(1),
  settingsPath: z.string(),
  /** True when the install created the settings file. */
  settingsCreated: z.boolean(),
  /** The backup that holds the settings bytes from before the first install; null when there was no file, or an edit since makes a byte restore unsafe. */
  originalBackup: z.string().nullable(),
  /** The sha256 of the settings text the latest install wrote. */
  writtenSha256: z.string(),
  added: z.array(EntrySchema),
  createdKeys: z.array(z.string()),
  links: z.array(z.object({ path: z.string(), target: z.string() })),
})
type Manifest = z.infer<typeof ManifestSchema>

function readManifest(deps: HooksDeps): Manifest | undefined {
  const text = deps.readText(deps.manifestPath)
  if (text === undefined) return undefined
  try {
    const parsed = ManifestSchema.safeParse(JSON.parse(text))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

const stamp = (now: Date): string => now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '').replace('T', '-')

/** A timestamped backup path that no earlier backup holds, so two runs in one second keep both. */
function backupPath(deps: HooksDeps): string {
  const base = `${deps.settingsPath}.bak-${stamp(deps.now())}`
  let candidate = base
  for (let n = 1; deps.fileExists(candidate); n++) candidate = `${base}-${n}`
  return candidate
}

/** The command string registered in settings: `~/` for a path under home, so a settings file moved between machines keeps working. */
function commandFor(deps: HooksDeps, name: HookName): string {
  const path = join(deps.hooksDir, `${name}.sh`)
  return path.startsWith(`${deps.home}/`) ? `~/${path.slice(deps.home.length + 1)}` : path
}

const entryFor = (deps: HooksDeps, name: HookName): HookEntry => ({ ...HOOKS[name], command: commandFor(deps, name), timeout: HOOK_TIMEOUT_SECONDS })

interface Flags {
  withAskGate: boolean
  dryRun: boolean
  yes: boolean
}

function parseFlags(args: string[], allowed: string[]): Flags | undefined {
  const flags: Flags = { withAskGate: false, dryRun: false, yes: false }
  for (const arg of args) {
    if (!allowed.includes(arg)) return undefined
    if (arg === '--with-ask-gate') flags.withAskGate = true
    else if (arg === '--dry-run') flags.dryRun = true
    else flags.yes = true
  }
  return flags
}

/** Asks unless `--yes`; false means the run stops with nothing written (and the exit code to report when it stops for a missing terminal). */
async function approved(deps: HooksDeps, flags: Flags, question: string): Promise<{ go: true } | { go: false; code: number }> {
  if (flags.dryRun) {
    deps.out('Dry run: nothing was changed.')
    return { go: false, code: 0 }
  }
  if (flags.yes) return { go: true }
  if (!deps.interactive) {
    deps.err('This is not a terminal, so docketship cannot ask. Re-run with --yes to apply the changes above.')
    return { go: false, code: 1 }
  }
  if (await deps.confirm(question)) return { go: true }
  deps.out('Nothing was changed.')
  return { go: false, code: 0 }
}

function printDiff(deps: HooksDeps, before: string, after: string): void {
  const diff = unifiedDiff(deps.settingsPath, before, after)
  if (diff !== '') for (const line of diff.split('\n')) deps.out(line)
}

async function install(args: string[], deps: HooksDeps): Promise<number> {
  const flags = parseFlags(args, ['--with-ask-gate', '--dry-run', '--yes'])
  if (flags === undefined) {
    deps.err(`usage: docketship ${USAGE}`)
    return 2
  }
  const names: HookName[] = flags.withAskGate ? HOOK_NAMES : ['goal-stop-cap', 'gh-app-write']
  // docketship#5206: npm prunes its npx cache, so a link into it stops resolving; `setup` keeps a copy that stays, and the links name the newest one.
  const fromNpx = deps.packageRoot.includes(NPX_SEGMENT)
  const packageRoot = fromNpx ? newestFixedPackageRoot(deps.fixedInstall) : deps.packageRoot
  if (packageRoot === undefined) {
    deps.err(`docketship hooks install is running from npm's npx cache, which npm may delete, and ${deps.fixedInstall.root} holds no docketship copy to link into.`)
    deps.err('Run docketship setup first (npx docketship setup copies docketship there), then run docketship hooks install again. Nothing was changed.')
    return 1
  }
  const links: Array<{ path: string; target: string; make: boolean }> = []
  for (const name of names) {
    const target = join(packageRoot, 'hooks', `${name}.sh`)
    const path = join(deps.hooksDir, `${name}.sh`)
    if (!deps.fileExists(target)) {
      deps.err(`This docketship package has no ${target}, so ${name} cannot be linked.`)
      return 1
    }
    const state = deps.linkState(path)
    if (state.kind === 'other' || (state.kind === 'symlink' && state.target !== target)) {
      deps.err(`${path} already exists and is not a link to ${target}. Docketship removes nothing it did not add: move that file aside, then run this again.`)
      return 1
    }
    links.push({ path, target, make: state.kind === 'none' })
  }

  const before = deps.readText(deps.settingsPath)
  const plan = planHooksInstall(before, deps.settingsPath, names.map((name) => entryFor(deps, name)))
  if (!plan.ok) {
    deps.err(plan.message)
    return 1
  }
  const toLink = links.filter((link) => link.make)
  if (plan.added.length === 0 && toLink.length === 0) {
    deps.out(`The docketship hooks (${names.join(', ')}) are already installed. Nothing changed.`)
    return 0
  }

  const backup = before === undefined ? undefined : backupPath(deps)
  for (const link of toLink) deps.out(`Link ${link.path} -> ${link.target}`)
  if (plan.added.length > 0) {
    deps.out(`Edit ${deps.settingsPath}${backup === undefined ? ' (new file)' : ` (a timestamped backup is written first: ${backup})`}:`)
    printDiff(deps, before ?? '', plan.next)
  }
  const decision = await approved(deps, flags, 'Write these changes?')
  if (!decision.go) return decision.code

  const previous = readManifest(deps)
  if (backup !== undefined && before !== undefined) deps.writeText(backup, before)
  if (plan.added.length > 0) deps.writeText(deps.settingsPath, plan.next)
  for (const link of toLink) deps.makeLink(link.target, link.path)
  const settingsNow = deps.readText(deps.settingsPath)
  const sameAsWritten = previous !== undefined && before !== undefined && sha256(before) === previous.writtenSha256
  const record: Manifest = {
    version: 1,
    settingsPath: deps.settingsPath,
    settingsCreated: previous?.settingsCreated ?? before === undefined,
    originalBackup: previous === undefined ? (backup ?? null) : sameAsWritten ? previous.originalBackup : null,
    writtenSha256: sha256(settingsNow ?? ''),
    added: [...(previous?.added ?? []), ...plan.added],
    createdKeys: [...new Set([...(previous?.createdKeys ?? []), ...plan.createdKeys])],
    links: [...(previous?.links ?? []).filter((old) => !links.some((link) => link.path === old.path)), ...links.map(({ path, target }) => ({ path, target }))],
  }
  deps.writeText(deps.manifestPath, `${JSON.stringify(record, null, 2)}\n`)
  deps.out(`Installed ${names.join(', ')}. \`docketship hooks uninstall\` removes exactly what this run added.`)
  return 0
}

/** docketship#5206: points every hook link the manifest recorded at `packageRoot`'s `hooks/` folder and rewrites the recorded targets, which `setup` runs before it removes the older copy those links name.
 * A link the user moved or repointed since the install is left alone. `ok` is false when a link could not be repointed, so the caller keeps the older copy. */
export function repointHookLinks(deps: HooksDeps, packageRoot: string): { ok: boolean } {
  const manifest = readManifest(deps)
  if (manifest === undefined) return { ok: true }
  let ok = true
  const links = manifest.links.map((link) => {
    const wanted = join(packageRoot, 'hooks', basename(link.target))
    if (link.target === wanted) return link
    const state = deps.linkState(link.path)
    if (state.kind !== 'symlink' || state.target !== link.target) return link
    if (!deps.fileExists(wanted)) {
      deps.err(`Could not repoint the hook link ${link.path}: ${wanted} does not exist.`)
      ok = false
      return link
    }
    deps.removeFile(link.path)
    deps.makeLink(wanted, link.path)
    deps.out(`Repointed the hook link ${link.path} -> ${wanted}`)
    return { path: link.path, target: wanted }
  })
  if (links.some((link, i) => link.target !== manifest.links[i]?.target)) deps.writeText(deps.manifestPath, `${JSON.stringify({ ...manifest, links }, null, 2)}\n`)
  return { ok }
}

/** What a `hooks uninstall` would act on: the settings entries, the links, and whether a manifest or the fallback found them. */
interface HooksFootprint {
  entries: HookEntry[]
  links: Array<{ path: string; target: string | undefined }>
  createdKeys: string[]
  manifest: Manifest | undefined
}

/** The footprint of this machine's docketship hooks. Without a manifest (an install by the retired `launchd/install-hooks.sh`), it is the two canonical entries and the links named for them that point at a file of the same name. */
export function hooksFootprint(deps: HooksDeps): HooksFootprint {
  const manifest = readManifest(deps)
  if (manifest !== undefined) return { entries: manifest.added, links: manifest.links, createdKeys: manifest.createdKeys, manifest }
  const links: HooksFootprint['links'] = []
  for (const name of HOOK_NAMES) {
    const path = join(deps.hooksDir, `${name}.sh`)
    const state = deps.linkState(path)
    if (state.kind === 'symlink' && basename(state.target) === `${name}.sh`) links.push({ path, target: undefined })
  }
  return { entries: HOOK_NAMES.map((name) => entryFor(deps, name)), links, createdKeys: [], manifest: undefined }
}

async function uninstall(args: string[], deps: HooksDeps): Promise<number> {
  const flags = parseFlags(args, ['--dry-run', '--yes'])
  if (flags === undefined) {
    deps.err(`usage: docketship ${USAGE}`)
    return 2
  }
  const footprint = hooksFootprint(deps)
  const before = deps.readText(deps.settingsPath)
  let next = before
  let removed: HookEntry[] = []
  if (before !== undefined) {
    const { manifest } = footprint
    const untouched = manifest !== undefined && sha256(before) === manifest.writtenSha256
    const original = untouched && manifest.originalBackup !== null ? deps.readText(manifest.originalBackup) : undefined
    const structural = planHooksUninstall(before, deps.settingsPath, footprint.entries, footprint.createdKeys)
    if (!structural.ok) {
      deps.err(structural.message)
      return 1
    }
    removed = structural.removed
    if (untouched && manifest.settingsCreated) next = undefined
    else if (original !== undefined) next = original
    else next = structural.next
  }
  const links = footprint.links.filter((link) => {
    const state = deps.linkState(link.path)
    return state.kind === 'symlink' && (link.target === undefined || state.target === link.target)
  })
  if (removed.length === 0 && next === before && links.length === 0) {
    if (footprint.manifest !== undefined && !flags.dryRun) deps.removeFile(deps.manifestPath)
    deps.out('No docketship hooks are installed. Nothing changed.')
    return 0
  }

  for (const link of links) deps.out(`Remove the link ${link.path}`)
  if (next !== before) {
    deps.out(`Edit ${deps.settingsPath}${next === undefined ? ' (delete: the install created it)' : ''}:`)
    printDiff(deps, before ?? '', next ?? '')
  }
  const decision = await approved(deps, flags, 'Write these changes?')
  if (!decision.go) return decision.code

  if (before !== undefined && next !== before) {
    deps.writeText(backupPath(deps), before)
    if (next === undefined) deps.removeFile(deps.settingsPath)
    else deps.writeText(deps.settingsPath, next)
  }
  for (const link of links) deps.removeFile(link.path)
  if (footprint.manifest !== undefined) deps.removeFile(deps.manifestPath)
  deps.out(`Removed ${removed.length} settings ${removed.length === 1 ? 'entry' : 'entries'} and ${links.length} ${links.length === 1 ? 'link' : 'links'}. The timestamped settings backups stay beside ${deps.settingsPath}.`)
  return 0
}

/** `docketship hooks install|uninstall`; the exit code is 0 when the run finished or the answer was no. */
export async function hooksMain(argv: string[], deps: HooksDeps): Promise<number> {
  const [verb, ...rest] = argv
  if (verb === 'install') return install(rest, deps)
  if (verb === 'uninstall') return uninstall(rest, deps)
  deps.err(`usage: docketship ${USAGE}`)
  return 2
}
