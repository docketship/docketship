import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { capabilityLines, contractLines } from './brief-lines.js'
import { readEnv } from '../config/env-file.js'
import { currentOwner } from '../core/owner.js'
import { ports } from '../ports/index.js'
import { FULL_PROFILE, type ProviderProfile } from '../core/provider-profile.js'

import { errorMessage } from '../util/errors.js'
import { srcRootUrl } from '../util/src-root-url.js'

/** Where this module's paths resolve from: its old `src/` root file in source, the bundle chunk once built (`src/util/src-root-url.ts`). */
const SRC_ROOT_URL = srcRootUrl(import.meta.url, 1)
/**
 * BRIEF-1 (#103): the directory holding the default template files. In source this is
 * src/templates/; in the bundle, dist/cli.js resolves it to dist/templates/, which the
 * build copies (tsup.config.ts).
 */
export const DEFAULT_TEMPLATE_DIR = fileURLToPath(new URL('./templates/', SRC_ROOT_URL))

/**
 * Reads every `.md` in `dir` once and returns a lookup over that copy. A rebuild or checkout that rewrites the
 * files under a running process then cannot pair new template text with the code the process already loaded
 * (picker-live, 2026-10-30: a rebuilt review-pr.md named {{settle}}, which the running bridge never supplied).
 */
export function snapshotTemplates(dir: string): (file: string) => string {
  const files = new Map(readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => [f, readFileSync(join(dir, f), 'utf8')]))
  return (file) => files.get(file) ?? readFileSync(join(dir, file), 'utf8')
}

const defaultTemplates = snapshotTemplates(DEFAULT_TEMPLATE_DIR)

const shellWord = (word: string): string => (/^[\w./@%+=:-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`)

/** A `subcommand` of the bundle's cli.js by absolute path, or `override` when it is set and not empty. */
function bundleCommand(subcommand: string, override: string | undefined, base: string | URL): string {
  if (override !== undefined && override !== '') return override
  return `${shellWord(process.execPath)} ${shellWord(fileURLToPath(new URL('./cli.js', base)))} ${subcommand}`
}

/**
 * docketship#2937: the hub names its own Node binary in each picker command, and a thread on another machine cannot run that path
 * (one Mac's `/Users/<name>/.nvm/versions/node/<version>/bin/node` does not exist on another). This swaps the hub's `execPath` for `node`,
 * which the thread's shell resolves on its own PATH, in every command `bundleCommand` built from `base`. A `DOCKETSHIP_*` override and
 * all other text pass through unchanged. `execPath` and `base` default to this process; a test passes a host whose execPath differs.
 * docketship#3686: with `cliPath` (the `cli.js` the other machine's agent reported), the command names that path in place of the hub's own, which the machine may not hold.
 */
export function retargetNode(text: string, host: { execPath?: string; base?: string | URL; cliPath?: string } = {}): string {
  const cli = shellWord(fileURLToPath(new URL('./cli.js', host.base ?? SRC_ROOT_URL)))
  return text.replaceAll(`${shellWord(host.execPath ?? process.execPath)} ${cli} `, `node ${host.cliPath === undefined ? cli : shellWord(host.cliPath)} `)
}

/**
 * BRIEF-5 (#107): the command a started thread runs to set its story's status. A thread's shell
 * does not have `docketship` on PATH, so the default names this node binary and the bundle's
 * cli.js (beside `base`) by absolute path. DOCKETSHIP_ISSUE_STATUS replaces it whole.
 * Run from src/ without the override, the default names src/cli.js, which does not exist.
 */
export function issueStatusCommand(env: NodeJS.ProcessEnv = ports().env.all(), base: string | URL = SRC_ROOT_URL): string {
  return bundleCommand('issue-status', readEnv(env, 'ISSUE_STATUS'), base)
}

/**
 * INBOX-9: the command a Verify thread runs to settle its epic. Resolved like `issueStatusCommand`;
 * DOCKETSHIP_EPIC_VERIFY replaces it whole.
 */
export function epicVerifyCommand(env: NodeJS.ProcessEnv = ports().env.all(), base: string | URL = SRC_ROOT_URL): string {
  return bundleCommand('epic-verify', readEnv(env, 'EPIC_VERIFY'), base)
}

/**
 * PICKER-93 (#93): the command a started thread runs to check that the live picker runs its merge
 * commit. Resolved like `issueStatusCommand`; DOCKETSHIP_VERIFY_LIVE replaces it whole.
 */
export function verifyLiveCommand(env: NodeJS.ProcessEnv = ports().env.all(), base: string | URL = SRC_ROOT_URL): string {
  return bundleCommand('verify-live', readEnv(env, 'VERIFY_LIVE'), base)
}

/**
 * VIEWS-4 (#256): the command a started thread runs to read the story, epic or PR body skeleton for a repo.
 * Resolved like `issueStatusCommand`; DOCKETSHIP_BODY_TEMPLATE replaces it whole.
 */
export function bodyTemplateCommand(env: NodeJS.ProcessEnv = ports().env.all(), base: string | URL = SRC_ROOT_URL): string {
  return bundleCommand('body-template', readEnv(env, 'BODY_TEMPLATE'), base)
}

/**
 * docketship#3189: the command a thread runs to post its `## For the owner` brief as a marked comment. Resolved like
 * `issueStatusCommand`; DOCKETSHIP_BRIEF replaces it whole. The subcommand is `brief post`.
 */
export function briefCommand(env: NodeJS.ProcessEnv = ports().env.all(), base: string | URL = SRC_ROOT_URL): string {
  return bundleCommand('brief post', readEnv(env, 'BRIEF'), base)
}

/**
 * docketship#3257: the command a thread runs to store its Run step. Resolved like `briefCommand`; DOCKETSHIP_RUN replaces it whole. The subcommand is `run post`.
 */
export function runCommand(env: NodeJS.ProcessEnv = ports().env.all(), base: string | URL = SRC_ROOT_URL): string {
  return bundleCommand('run post', readEnv(env, 'RUN'), base)
}

/** docketship#4073: the command a thread runs to read a lesson its Start brief lists. Resolved like `issueStatusCommand`; DOCKETSHIP_LESSON replaces it whole. */
export function lessonCommand(env: NodeJS.ProcessEnv = ports().env.all(), base: string | URL = SRC_ROOT_URL): string {
  return bundleCommand('lesson', readEnv(env, 'LESSON'), base)
}

/**
 * Story #4312: the command a thread runs to file a story under its epic with its `## Related` section. Resolved like
 * `issueStatusCommand`; DOCKETSHIP_STORY_FILE replaces it whole. The subcommand is `story file`.
 */
export function storyFileCommand(env: NodeJS.ProcessEnv = ports().env.all(), base: string | URL = SRC_ROOT_URL): string {
  return bundleCommand('story file', readEnv(env, 'STORY_FILE'), base)
}

/**
 * Story #1207: the command a thread runs to list the stories and PRs related to its story. Resolved like
 * `issueStatusCommand`; DOCKETSHIP_STORY_RELATED replaces it whole. The subcommand is `story related`.
 */
export function storyRelatedCommand(env: NodeJS.ProcessEnv = ports().env.all(), base: string | URL = SRC_ROOT_URL): string {
  return bundleCommand('story related', readEnv(env, 'STORY_RELATED'), base)
}

/**
 * reqts/raptor-review.md: the command a thread runs to list exports its diff added that nothing calls. Resolved like
 * `issueStatusCommand`; DOCKETSHIP_RAPTOR replaces it whole. The subcommand is `raptor candidates`.
 */
function raptorCommand(env: NodeJS.ProcessEnv = ports().env.all(), base: string | URL = SRC_ROOT_URL): string {
  return bundleCommand('raptor candidates', readEnv(env, 'RAPTOR'), base)
}

/** docketship#4010: the command a thread runs to read an issue or PR through the hub. Resolved like `issueStatusCommand`; DOCKETSHIP_GH_GET replaces it whole. */
export function ghGetCommand(env: NodeJS.ProcessEnv = ports().env.all(), base: string | URL = SRC_ROOT_URL): string {
  return bundleCommand('gh get', readEnv(env, 'GH_GET'), base)
}

/**
 * #4396: the command a thread runs to take a repo's App installation token before a GitHub write. A bare `docketship` is not on a
 * thread's PATH, so the lookup printed nothing and `gh` wrote on the stored login. DOCKETSHIP_GH_TOKEN_COMMAND replaces it whole.
 */
export function ghTokenCommand(env: NodeJS.ProcessEnv = ports().env.all(), base: string | URL = SRC_ROOT_URL): string {
  return bundleCommand('gh-token', readEnv(env, 'GH_TOKEN_COMMAND'), base)
}

/**
 * #427: the command a thread runs to edit an issue or PR body by one named change, keeping any edit another writer made after the thread read the body.
 * Resolved like `issueStatusCommand`; DOCKETSHIP_BODY_EDIT replaces it whole.
 */
export function bodyEditCommand(env: NodeJS.ProcessEnv = ports().env.all(), base: string | URL = SRC_ROOT_URL): string {
  return bundleCommand('body-edit', readEnv(env, 'BODY_EDIT'), base)
}

/** #4396: the command a Repro thread runs to start a sandbox bridge. Resolved like `issueStatusCommand`; DOCKETSHIP_SANDBOX_UP replaces it whole. */
export function sandboxUpCommand(env: NodeJS.ProcessEnv = ports().env.all(), base: string | URL = SRC_ROOT_URL): string {
  return bundleCommand('sandbox up --json', readEnv(env, 'SANDBOX_UP'), base)
}

/**
 * #655: the command a thread runs to read a repo's resolved merge policy outside the brief, in place of conductor's
 * `master-policy show`. Resolved like `issueStatusCommand`; DOCKETSHIP_POLICY replaces it whole.
 */
export function policyCommand(env: NodeJS.ProcessEnv = ports().env.all(), base: string | URL = SRC_ROOT_URL): string {
  return bundleCommand('policy', readEnv(env, 'POLICY'), base)
}

/** `{{name}}`, or `{{owner.name}}` and `{{owner.login}}`: the owner (docketship#3293) is the one value every template may name without the row supplying it. */
const VARIABLE = /\{\{([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)?)\}\}/g

function ownerVariable(variable: string): string | undefined {
  const owner = currentOwner()
  return variable === 'owner.name' ? owner.name : variable === 'owner.login' ? owner.login : undefined
}

/** `file` only names the template in the error. A file's one trailing newline is dropped, so an editor that adds it changes nothing. */
function substitute(file: string, source: string, vars: Record<string, string>): string {
  return source.replace(/\n$/, '').replace(VARIABLE, (_, variable: string) => {
    const value = vars[variable] ?? ownerVariable(variable)
    if (value === undefined) throw new Error(`template ${file} names {{${variable}}}, which the row does not supply`)
    return value
  })
}

/**
 * Reads `<dir>/<name>.md` and replaces each `{{variable}}` with its value. Substitution is
 * the whole language: the code that builds `vars` owns every loop and conditional.
 */
export function renderTemplate(name: string, vars: Record<string, string>, dir: string = DEFAULT_TEMPLATE_DIR): string {
  const file = `${name}.md`
  const source = dir === DEFAULT_TEMPLATE_DIR ? defaultTemplates(file) : readFileSync(join(dir, file), 'utf8')
  return substitute(file, source, vars)
}

/**
 * BRIEF-2 (#104): the actions whose first message a personal copy (`<action>.md`) or a repo's committed template replaces.
 * VIEWS-3 (#41): `reconfirm` replaces the `_reconfirm` block a stale Start or Answer thread opens with, and `verify` replaces `verify-issue`. docketship#313: `define` replaces `define-issue`.
 */
export const TEMPLATE_ACTIONS = ['start', 'answer', 'review', 'unblock', 'thread', 'wake', 'reconfirm', 'verify', 'define', 'repro'] as const
export type TemplateAction = (typeof TEMPLATE_ACTIONS)[number]

/** BRIEF-2: one layer above the packaged default. */
export interface TemplateOverride {
  text: string
  source: 'personal' | 'repo'
  /** BRIEF-3 (#105): a layer that names an unknown variable throws instead of handing over to the next layer; the settings preview sets it. */
  strict?: true
}

/** BRIEF-3 (#105): the settings page's name for each action. */
export const TEMPLATE_LABELS: Record<TemplateAction, string> = {
  start: 'Start',
  answer: 'Answer',
  review: 'Review',
  unblock: 'Unblock',
  thread: 'Thread on this',
  wake: 'Wake',
  reconfirm: 'Reconfirm',
  verify: 'Verify',
  define: 'Define',
  repro: 'Repro',
}

/**
 * BRIEF-3: the packaged file whose text the settings page shows for an action with no override. An action
 * with several defaults (issue row, local row) shows its issue-row one.
 */
export const TEMPLATE_SEED_FILES: Record<TemplateAction, string> = {
  start: 'start-issue',
  answer: 'answer-issue',
  review: 'review-issue',
  unblock: 'unblock-issue',
  thread: 'thread',
  wake: 'wake',
  reconfirm: '_reconfirm',
  verify: 'verify-issue',
  define: 'define-issue',
  repro: 'repro-issue',
}

/** #282: `renderAction` calls this with the names of the variables a call supplies. */
export type VariableRecorder = (action: TemplateAction, names: readonly string[]) => void

/**
 * #282: runs `build` (a synchronous message builder) with a recorder and returns the variable names each action's `renderAction` calls
 * supplied during it. The builders own their variables, so the settings page reads the list from them. #1424: `build` passes the recorder
 * to the builder, so no state outlives the call.
 */
export function recordVariables(build: (record: VariableRecorder) => unknown): Map<TemplateAction, Set<string>> {
  const found = new Map<TemplateAction, Set<string>>()
  build((action, names) => {
    const seen = found.get(action) ?? new Set<string>()
    for (const name of names) seen.add(name)
    found.set(action, seen)
  })
  return found
}

/** What `renderAction` takes beyond the action and its variables: the template directory, the warning sink, and a recorder of variable names. */
interface RenderSeams {
  dir?: string
  warn?: (message: string) => void
  record?: VariableRecorder
}

/**
 * BRIEF-2 (#104): renders `action` from the first of `layers` (personal, then repo) whose text names only variables
 * the row supplies, else from the packaged default `name`. A layer that names an unknown variable logs the error and
 * hands over to the next layer, so a typo in an override cannot block a Start.
 */
export function renderAction(
  action: TemplateAction,
  name: string,
  vars: Record<string, string>,
  layers: readonly TemplateOverride[] = [],
  { dir = DEFAULT_TEMPLATE_DIR, warn = console.warn, record }: RenderSeams = {},
): string {
  record?.(action, Object.keys(vars))
  for (const layer of layers) {
    try {
      return substitute(`${action}.md`, layer.text, vars)
    } catch (error) {
      if (layer.strict === true) throw error
      warn(`${layer.source} template ${action}.md skipped: ${errorMessage(error)}`)
    }
  }
  return renderTemplate(name, vars, dir)
}

/**
 * BRIEF-2: the `layers` that render with `vars`, each failing layer logged once. A builder that renders one action
 * several times (the Thread on this byte cap) filters first, so a bad override warns once and not once per render.
 */
export function usableLayers(action: TemplateAction, vars: Record<string, string>, layers: readonly TemplateOverride[], warn: (message: string) => void = console.warn): TemplateOverride[] {
  return layers.filter((layer) => {
    try {
      substitute(`${action}.md`, layer.text, vars)
      return true
    } catch (error) {
      if (layer.strict === true) throw error
      warn(`${layer.source} template ${action}.md skipped: ${errorMessage(error)}`)
      return false
    }
  })
}

/**
 * docketship#1076: the template variables that name a capability a provider may lack (`watch_pull_request` and the other T3 MCP tools,
 * the Stop hook's rejection cap, the `/goal` command). The partials always come from the packaged directory, since a custom `dir` holds only the fragments it overrides. The full profile renders the text the briefs carried before profiles existed.
 */
export function capabilityVars(profile: ProviderProfile): Record<'secretsRule' | 'waitRules' | 'checksWake' | 'previewRef' | 'askGateNote' | 'wakeName' | 'noWatch' | 'stopCap' | 'goalLead', string> {
  const lines = capabilityLines(profile.mcp)
  return {
    secretsRule: renderTemplate('_cap-secrets', lines),
    waitRules: renderTemplate('_cap-wait-rules', lines),
    checksWake: renderTemplate('_cap-checks-wake', lines),
    previewRef: profile.mcp ? ', or in a file opened with preview_open whose path the question text names' : '',
    askGateNote: profile.stopHook ? ' An ask-gate hook denies an AskUserQuestion call that breaks these rules.' : '',
    wakeName: profile.mcp ? 'watch_pull_request' : 'bridge wake',
    noWatch: profile.mcp ? 'call no `watch_pull_request`, ' : '',
    stopCap: profile.stopHook ? ' After two consecutive Stop-hook rejections with nothing you checked having changed, send one line and make no more tool calls.' : '',
    goalLead: profile.slashGoal ? '/goal ' : 'Goal: ',
  }
}

/** docketship#1076: a thread whose provider has no AskUserQuestion tool parks a decision, as an autostarted thread does. */
export const parksDecisions = (autostart: boolean, profile: ProviderProfile): boolean => autostart || !profile.askTool

/**
 * docketship#1065: the CI Node the work rules name comes from a `.nvmrc`, found by walking up from `start`
 * (the packaged templates dir sits inside its repo, so the walk ends at the docketship checkout). A `dir`
 * override walks its repo first and falls back to the packaged repo's own `.nvmrc`. No `.nvmrc` anywhere
 * throws: a rendered "Node " with no number reads worse than a loud failure.
 */
function ciNodeMajor(start: string = DEFAULT_TEMPLATE_DIR): string {
  for (const root of [start, DEFAULT_TEMPLATE_DIR]) {
    let current = root
    for (;;) {
      let text = ''
      try {
        text = readFileSync(join(current, '.nvmrc'), 'utf8').trim()
      } catch {
        // no .nvmrc here; keep walking up
      }
      if (text !== '') return text
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
  }
  throw new Error(`no .nvmrc above ${start} or ${DEFAULT_TEMPLATE_DIR}; the work rules cannot name the CI Node`)
}

/** docketship#2700: the owner-only gate every work brief carries. The partial always comes from the packaged directory. */
const ownerOnlyRule = (parks: boolean): string => {
  const rule = renderTemplate('_owner-only', {}).trimEnd()
  // docketship#2958: the typed ask names AskUserQuestion, so a thread that parks its decisions (an autostart, or a provider with no ask tool) does not carry it.
  return parks ? rule : `${rule}\n\n${renderTemplate('_typed-ask', {}).trimEnd()}`
}

/** BRIEF-4: the shared fragments every default that works or waits ends with (`{{workRules}}`, `{{contract}}`). */
export function ruleVars(dir: string = DEFAULT_TEMPLATE_DIR, autostart = false, profile: ProviderProfile = FULL_PROFILE): { workRules: string; contract: string } {
  const vars = partialVars(dir, autostart, profile)
  return { workRules: renderTemplate('_work-rules', vars.workRules, dir), contract: renderTemplate('_contract', vars.contract, dir) }
}

/**
 * docketship#4271: the command that prints a trigger rule with this thread's commands, owner and profile filled in.
 * Resolved like `issueStatusCommand`; DOCKETSHIP_RULE replaces it whole. `profile` and `autostart` become flags, so the rule renders as the brief did.
 */
function ruleCommand(autostart: boolean, profile: ProviderProfile, env: NodeJS.ProcessEnv = ports().env.all(), base: string | URL = SRC_ROOT_URL): string {
  const flags = [...(autostart ? ['--autostart'] : []), ...profileFlags(profile)]
  return [bundleCommand('rule', readEnv(env, 'RULE'), base), ...flags].join(' ')
}

/** The flags `parseRuleFlags` reads back into `profile`: none for the full profile, `--bare` for the bare one, and one `--no-<capability>` per missing capability otherwise. */
function profileFlags(profile: ProviderProfile): string[] {
  if (profile.slashGoal && profile.stopHook && profile.askTool && profile.mcp) return []
  if (!profile.slashGoal && !profile.stopHook && !profile.askTool && !profile.mcp) return ['--bare']
  return [...(profile.slashGoal ? [] : ['--no-slash-goal']), ...(profile.stopHook ? [] : ['--no-stop-hook']), ...(profile.askTool ? [] : ['--no-ask-tool']), ...(profile.mcp ? [] : ['--no-mcp'])]
}

/** The variables every template under `rules/` and both partials draw from; a rule file renders with the union. */
function partialVars(dir: string, autostart: boolean, profile: ProviderProfile): { workRules: Record<string, string>; contract: Record<string, string> } {
  // docketship#726: an autostarted thread parks a question under `## Parked`, so its contract holds no AskUserQuestion ending. docketship#1076: so does a thread whose provider has no ask tool.
  const capability = capabilityVars(profile)
  const parks = parksDecisions(autostart, profile)
  // docketship#4271: the one line each partial's pointer block opens with.
  const rulesRead = `read a file with \`${ruleCommand(autostart, profile)} <file>\` before you act on its trigger`
  return {
    workRules: { ghGet: ghGetCommand(), ghToken: ghTokenCommand(), bodyEdit: bodyEditCommand(), policy: policyCommand(), storyRelated: storyRelatedCommand(), storyFile: storyFileCommand(), raptor: raptorCommand(), secretsRule: capability.secretsRule, waitRules: capability.waitRules, ciNode: ciNodeMajor(dir), rulesRead },
    contract: { ownerOnly: ownerOnlyRule(parks), verifyLive: verifyLiveCommand(), brief: briefCommand(), run: runCommand(), checksWake: capability.checksWake, rulesRead, ...contractLines(parks, capability) },
  }
}

/** docketship#4271: the subdirectory of the packaged templates holding the rules a brief names by trigger and path instead of carrying their text. */
const RULES_SUBDIR = 'rules'

/** The `.md` file names under the packaged `rules/` directory, sorted; empty when it has none. */
export function ruleFiles(): string[] {
  try {
    return readdirSync(join(DEFAULT_TEMPLATE_DIR, RULES_SUBDIR)).filter((f) => f.endsWith('.md')).sort()
  } catch {
    return []
  }
}

/**
 * docketship#4271: the text of one trigger rule, `rules/<name>.md` under the packaged templates, rendered for a thread that parks or asks.
 * `name` is a file name from `ruleFiles`, with or without the `rules/` prefix and the `.md` suffix; any other value throws and lists the names.
 */
export function renderRule(name: string, autostart = false, profile: ProviderProfile = FULL_PROFILE): string {
  const bare = name.replace(/^rules\//, '').replace(/\.md$/, '')
  const files = ruleFiles()
  if (!files.includes(`${bare}.md`)) throw new Error(`no rule file "${name}"; the rule files are ${files.map((f) => f.replace(/\.md$/, '')).join(', ')}`)
  const vars = partialVars(DEFAULT_TEMPLATE_DIR, autostart, profile)
  return substitute(`${RULES_SUBDIR}/${bare}.md`, readFileSync(join(DEFAULT_TEMPLATE_DIR, RULES_SUBDIR, `${bare}.md`), 'utf8'), { ...vars.workRules, ...vars.contract })
}
