import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { AUDIT_METRICS } from '../core/audit-scores.js'
import { OwnerSchema, setOwner } from '../core/owner.js'
import { RUNTIME_MODES } from '../core/runtime-modes.js'
import { RepoAliasesSchema, setRepoAliases } from '../core/repo-alias.js'
import { readJson } from '../state/json-file.js'
import { normalizeProject } from './project-path.js'


const ModelCellSchema = z.object({
  instanceId: z.string().min(1),
  model: z.string().min(1),
  options: z.array(z.object({ id: z.string(), value: z.union([z.string(), z.boolean()]) })).optional(),
})

/** #3316: the weekly OpenRouter allowance for a key with no weekly limit of its own; a key that reports a weekly budget uses that budget. `weekStarts` is the weekday the week begins, at 00:00 local (default `monday`). */
const OpenRouterSchema = z
  .object({
    weeklyAllowanceUsd: z.number().positive().optional(),
    weekStarts: z.enum(['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']).optional(),
  })
  .strict()

/** The `modelSelect` block: also the shape the Settings page saves to `model-select.json`. */
export const ModelSelectSchema = z.object({
  threshold: z.number().min(0).max(100).optional(),
  /** #1186: true lets an Auto pick use the OpenRouter lane (opencode) when no Claude account has room. */
  overflow: z.boolean().optional(),
  /** #808: claude-swap account email -> T3 instance id, overriding the mapping derived from each instance's `auth.email`. */
  accounts: z.record(z.string(), z.string().min(1)).optional(),
  // partialRecord: zod 4's `record` over an enum requires every key, which would reject a config that names one cell.
  // docketship#5100: `daily` stays accepted; a stored table from before the kind split applies it to both daily rows.
  table: z.partialRecord(z.enum(['menial', 'daily', 'daily-coding', 'daily-general', 'deep']), z.partialRecord(z.enum(['claude', 'openrouter']), ModelCellSchema)).optional(),
  /** docketship#5100: `owner/repo` -> `coding | general`; a `kind:general` label on the issue wins over this entry. */
  kinds: z.record(z.string(), z.enum(['coding', 'general'])).optional(),
  escalation: ModelCellSchema.optional(), // docketship#3835: `escalation` is the model of the escalated Fix; unset, the strongest Claude cell of the table
})

const ThreadSettingsSchema = z.object({
  // #804: a launch override may carry `options` (the reasoning level); the config default does not.
  modelSelection: z.object({ instanceId: z.string().min(1), model: z.string().min(1), options: ModelCellSchema.shape.options }),
  runtimeMode: z.enum(RUNTIME_MODES),
  interactionMode: z.enum(['default', 'plan']),
  /** Base branch a new option worktree branches from. Unset resolves origin/develop, local develop, origin/HEAD, then the checkout's current branch. */
  baseBranch: z.string().min(1).optional(),
})
export type ThreadSettings = z.infer<typeof ThreadSettingsSchema>

// PICKER-14 (claude-conductor (retired) picker-page-design.md "Provider and approval pickers"): T3
// exposes no bearer-token-reachable endpoint listing provider instances and
// their models (checked against packages/contracts/src/environmentHttp.ts's
// full EnvironmentHttpApi surface), so the picker page reads the choices
// from this bridge config array instead.
// #804: a model's reasoning levels in T3 cache order; `optionId` is the option key a launch sends (`effort` on claudeAgent, `variant` on opencode).
const ReasoningSchema = z.object({
  optionId: z.string().min(1),
  levels: z.array(z.object({ id: z.string().min(1), label: z.string().min(1) })),
  defaultLevel: z.string().min(1).optional(),
})
const ProviderModelSchema = z.object({ model: z.string().min(1), label: z.string().min(1), reasoning: ReasoningSchema.optional() })
const ProviderInstanceSchema = z.object({
  instanceId: z.string().min(1),
  label: z.string().min(1),
  models: z.array(ProviderModelSchema).min(1),
})
export type ProviderInstance = z.infer<typeof ProviderInstanceSchema>

export const DEFAULT_CONFIG_DIR = join(homedir(), '.config', 'docketship')
/** PICKOWN-3: the bridge's own state: `picker.db` (option and tracker snapshots). */
/** docketship#2367: the hub's own relay session, in a `hub/` subdirectory so its `github-user-token.json` (written next to a session file) never replaces the bridge's. */
export const HUB_RELAY_SESSION_PATH = join(DEFAULT_CONFIG_DIR, 'hub', 'relay-session')

export const DEFAULT_STATE_DIR = join(homedir(), '.local', 'state', 'docketship')

/** #4115: the port the hub binds by default (`hub serve --port`, `DEFAULT_HUB_PORT` in `onboard/setup.ts`). The per-machine bridge that had its own default port is deleted (#2368). */
const DEFAULT_PORT = 8977

/** ENV-1 (#741): a remote T3 environment. The token is read from the environment variable `tokenEnv` names, never from the config file. */
const EnvironmentSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  label: z.string().min(1),
  t3Url: z.url(),
  tokenEnv: z.string().min(1),
  /** #772: provider instance ids differ per machine. Maps an instance id the bridge chose (its config default, policy or override) to the id that machine's T3 uses; an id with no entry passes through. */
  instanceMap: z.record(z.string().min(1), z.string().min(1)).optional(),
})

/**
 * docketship#1342: the T3 Connect account whose linked environments the lease holder reads beside `environments`. The access token and the ES256 private
 * key (a JWK as JSON) come from the environment variables named here, never from the config file.
 */
const T3ConnectSchema = z.object({
  /** The relay's origin; unset reads `https://relay.t3.codes`. */
  origin: z.url().default('https://relay.t3.codes'),
  accessTokenEnv: z.string().min(1),
  dpopKeyEnv: z.string().min(1),
})
export type T3ConnectConfig = z.infer<typeof T3ConnectSchema>

export const ConfigSchema = z.object({
  t3Url: z.url(),
  /** docketship#3293: the person this install works for. Briefs, hooks and page strings name `owner.name`. Absent: the hub and bridge read the login from `gh api user` at boot (`resolveOwner`). `docketship setup` writes it. */
  owner: OwnerSchema.optional(),
  /** docketship#3339: repo renames this install has seen, `{ from, to }` owner/repo slugs, oldest first. A thread id minted under `from` decodes to `to` (src/core/repo-alias.ts). `docketship repo-rename` adds the entry. */
  repoAliases: RepoAliasesSchema.optional(),
  /** docketship#3293: the `ask-gate` hook's own rules. `triggers` are words or phrases (`pulumi up`, `prod`) that make a question a Tier 2 decision needing a `HIGH:` header. Absent: no trigger beyond the generic ones. */
  askGate: z.object({ triggers: z.array(z.string().min(1)).default([]) }).strict().optional(),
  /** ENV-1 (#741): remote T3 environments beside the local one (`t3Url`, id `local`). Ids are unique and never `local`. */
  environments: z
    .array(EnvironmentSchema)
    .refine((list) => new Set(list.map((e) => e.id)).size === list.length, { message: 'environment ids must be unique' })
    .refine((list) => list.every((e) => e.id !== 'local'), { message: "environment id 'local' is reserved for t3Url" })
    .optional(),
  /** docketship#1342: the environments linked to a T3 Connect account, read by the lease holder in addition to `environments`. */
  t3Connect: T3ConnectSchema.optional(),
  /** #1026: the name this bridge's own machine shows on thread buttons when remote `environments` exist. Unset reads `This machine`. */
  localLabel: z.string().min(1).optional(),
  /** docketship#3301: the origins the hub's `/api/t3-theme-report` answers CORS for. Unset reads the T3 frame origins (`null` and `t3code://app`). */
  t3Origins: z.array(z.string().min(1)).optional(),
  /**
   * docketship#3299: the hub's own address. `origin` is what a browser shows in its address bar, for example `https://hub.example.com:8977` (https, no path); its host name is the passkey relying-party ID,
   * and a passkey registers and signs in against this origin alone. Unset: the hub offers the password only.
   */
  hub: z.object({ origin: z.url().refine((value) => new URL(value).protocol === 'https:' && new URL(value).origin === value, { message: 'hub.origin must be an https origin with no path or trailing slash' }) }).strict().optional(),
  /** docketship#5197: `setup --hub-only` sets this on a machine that runs the hub and no agent; the hub's `setup-page` view reports it as `hubOnly`. Absent: false. */
  hubOnly: z.boolean().optional(),
  port: z.number().int().min(0).max(65535).default(DEFAULT_PORT),
  /** PICKER-54: bridge-backed picker preferences (`prefs-store.ts`), so they survive a switch between the bridge's loopback and tailnet hostnames. */
  prefsPath: z.string().min(1).default(join(DEFAULT_CONFIG_DIR, 'prefs.json')),
  /** BRIEF-2 (#104): where personal template copies live (`<action>.md`). Unset resolves `templates/` in the config directory. */
  templatesDir: z.string().min(1).optional(),
  /** PICKOWN-3: the project registry the bridge builds its options from. Every repo in it with a `docs/goals/EPICS.md` is listed. #2348: no default path; unset, or a file that does not exist, reads as no registry. */
  registryPath: z.string().min(1).optional(),
  /** CONFIG-3 (#38): this machine's personal settings (`local-config.ts`): checkout dirs and the `parent`, `cap`, `loop` and `args` keys. A missing file reads as empty. `loadConfig` fills in `~/.config/docketship/local.json`; unset (a test config), registry entries need their own `dir`. */
  localConfigPath: z.string().min(1).optional(),
  /** CONFIG-1 (#148): the workspace default config (`policy/default-config.ts`), a JSON file in the workspace's config repo. Unset: repo policy resolves from package defaults and each `projects.json` entry only. */
  defaultConfigPath: z.string().min(1).optional(),
  /** PICKOWN-3: where the bridge keeps `picker.db`. Never conductord's `conductor.db` or checkouts. */
  stateDir: z.string().min(1).default(DEFAULT_STATE_DIR),
  default: ThreadSettingsSchema,
  projects: z.record(z.string(), ThreadSettingsSchema).default({}),
  providers: z.array(ProviderInstanceSchema).default([]),
  /** docketship#2148: true archives, in T3, a thread docketship settled with no open question (no user-input request, no parked question), so it leaves the project list. T3 cannot move a thread between projects, so a thread that asks for input stays where it launched. Absent: nothing is archived. */
  archiveQuietThreads: z.boolean().optional(),
  /** ONBOARD-14 (#223): where this machine's git checkouts live; `docketship init` asks and writes it. Absent: the wizard scans the usual code directories. */
  checkoutRoots: z.array(z.string().min(1)).min(1).optional(),
  /** docketship#363: the most done-check runs this machine's agent runs at once; a run over the cap waits for a free slot. Absent: 2. */
  maxConcurrentChecks: z.number().int().positive().optional(),
  /** ONBOARD-14 (#223): max threads running at once, as `docketship init` records it. The hub's launch verbs queue a Start at the cap (ONBOARD-252, #252). */
  maxThreads: z.number().int().positive().optional(),
  /** docketship#734: the autostart model selector. `threshold` is the 7-day percent at which the active claude-swap account stops keeping the Claude lane open (default 70); a 5-hour window at 100% or a sentinel account also leaves the Claude lane. `table` replaces cells of the tier x lane default. */
  modelSelect: ModelSelectSchema.optional(),
  /** #3316: the weekly OpenRouter allowance (`OpenRouterSchema`). */
  openrouter: OpenRouterSchema.optional(),
  /** docketship#4725: the ssh host of the other Mac. `docketship audit-daily` reads that Mac's owner leak denylist over ssh and reports whether the two copies hold the same terms. Absent: no comparison. A value `ssh` would read as an option fails the config. */
  leakDenylistPeer: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.@-]*$/).optional(),
  /** docketship#2700: the hub's answer pass runs this command with the pass's brief on stdin and reads one JSON decision from stdout (`answerPrompt`, `parseAnswer`: src/core/answer-pass.ts), for example `["claude", "-p", "--model", "claude-sonnet-5-5"]`. Absent: no pass; every question reaches the owner. */
  /** docketship#370: the hub counts its repo's `develop` merges each UTC day and, on a day with 20 or more, posts the clear-day result (`fix-clear: clear on a N-merge day` or `fix-clear: not clear`) as one comment on this epic. Absent: the hub posts nothing. */
  clearDay: z.object({ repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/), epic: z.number().int().positive() }).strict().optional(),
  answerPass: z.object({ command: z.array(z.string().min(1)).min(1), timeoutMs: z.number().int().positive().optional() }).strict().optional(),
  /** docketship#4222: the hub's curator runs this command once per settled thread, the prompt on stdin and one JSON delta on stdout (`curatorPrompt`, `parseCuratorStdout`: src/core/curator-prompt.ts), for example `["claude", "-p", "--model", "claude-sonnet-5-5"]`. Absent: the hub runs no curator and prints a `curator: off` line at start. */
  curator: z.object({ command: z.array(z.string().min(1)).min(1), timeoutMs: z.number().int().positive().optional() }).strict().optional(),
  /** docketship#2759: `docketship design judge` runs this command once per persona and screenshot, the brief on stdin and one JSON verdict on stdout (`judgePrompt`, `parseVerdict`: src/core/design-judge.ts). Absent: `claude -p --model claude-sonnet-5-5` with the Read tool on the screenshot directory. */
  designJudge: z.object({ command: z.array(z.string().min(1)).min(1), timeoutMs: z.number().int().positive().optional() }).strict().optional(),
  /** docketship#2760: `docketship design loop` runs this command once per round with the change brief on stdin, in the checkout; it edits the target's source (`changePrompt`: src/core/design-loop.ts). Absent: `claude -p --model claude-sonnet-5-5 --permission-mode acceptEdits --allowedTools Read,Edit,Write,Glob,Grep`. */
  designLoop: z.object({ command: z.array(z.string().min(1)).min(1), timeoutMs: z.number().int().positive().optional() }).strict().optional(),
  /** Overrides the T3 provider-cache directory (`src/t3/provider-cache.ts`). Tests point this at a fixture dir; unset resolves `~/.t3/caches`. */
  t3CacheDir: z.string().min(1).optional(),
  /** Hostnames the loopback guard also accepts, e.g. a Tailscale `serve` name (PICKER-20). Tailnet only; never a Funnel name. */
  allowedHosts: z.array(z.string().min(1)).default([]),
  /** The GitHub reader reads each repo's PR work (#896). On by default (#816): PR rows, `prFacts` and the auto-merge rule read it, and without it the derive holds no PR rows. `false` skips the pr-graph reads, which spend GitHub GraphQL budget. */
  workGraph: z.boolean().default(true),
  /** #1139: minutes a webhook-covered repo may hear no delivery before the reader reads it whole; the sweep runs this often. Absent: 15. */
  reconcileMinutes: z.number().positive().optional(),
  /** LIVE-4a (#121): the GitHub App the bridge reads through. Absent: every read runs on the `gh` login. */
  githubApp: z
    .object({
      appId: z.number().int().positive(),
      privateKeyPath: z.string().min(1).default(join(DEFAULT_CONFIG_DIR, 'github-app.pem')),
    })
    .optional(),
  /**
   * LIVE-7 (#138): the hosted relay that fans the shared App's webhooks out to every signed-in bridge. `docketship
   * relay-login` saves the session at `sessionPath`.
   */
  relay: z
    .object({
      url: z.url(),
      clientId: z.string().min(1),
      sessionPath: z.string().min(1).default(join(DEFAULT_CONFIG_DIR, 'relay-session')),
    })
    .optional(),
  /** docketship#3314: `aliases` maps an account key (`accountKeyOf`, a 16-character hex id) to the name its stored usage readings carry instead of `Account N`. Read by the hub only; an agent never gets it. */
  usage: z.object({ aliases: z.record(z.string().min(1), z.string().min(1)).default({}) }).strict().optional(),
  /** docketship#409 (reqts/audit-scores.md, "Drift and launch"): the band of an audit metric over its default (20% worse than baseline, with a minimum absolute change in the metric's unit: seconds for `ci-median`, a 0 to 1 share for `ci-unrelated-failure`, a count of items for the other two). Read by the hub only. */
  audits: z.object({
    bands: z.partialRecord(z.enum(AUDIT_METRICS as [string, ...string[]]), z.object({ percent: z.number().positive().optional(), minAbsolute: z.number().nonnegative().optional() }).strict()).default({}),
  }).strict().optional(),
  /** docketship#1030: the shared state store behind the synced GitHub reader (`sqlite:<path>` or `memory:`). The bridge logs only its scheme. */
  stateStore: z.object({ url: z.string().min(1) }).optional(),
})
export type Config = z.infer<typeof ConfigSchema>

/** docketship#5222: the smallest file `loadConfig` accepts: T3's default local address and the setup wizard's default thread settings. `docketship join` writes it on a machine with no config, and the agent reads as it when the file is missing. */
export const MINIMAL_CONFIG = {
  t3Url: 'http://127.0.0.1:3773',
  default: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'approval-required', interactionMode: 'default' },
} as const

/** The config the agent reads when `path` does not exist: `MINIMAL_CONFIG` with the schema's defaults, no registry, and `local.json` beside `path`. */
export function minimalConfig(path: string): Config {
  return { ...ConfigSchema.parse(MINIMAL_CONFIG), localConfigPath: join(dirname(path), 'local.json') }
}

export function loadConfig(path: string): Config {
  if (!existsSync(path)) throw new Error(`no config found; create one at ${path} (see config.example.json for the format)`)
  const config = readJson(path, ConfigSchema, 'config')
  if (config.owner !== undefined) setOwner(config.owner)
  if (config.repoAliases !== undefined) setRepoAliases(config.repoAliases)
  return { ...config, localConfigPath: config.localConfigPath ?? join(DEFAULT_CONFIG_DIR, 'local.json') }
}

export function settingsFor(config: Pick<Config, 'default' | 'projects'>, root: string): ThreadSettings {
  const wanted = normalizeProject(root)
  const match = Object.entries(config.projects).find(([key]) => normalizeProject(key) === wanted)
  return match?.[1] ?? config.default
}

/**
 * Checks a start request's chosen model against the configured provider
 * catalog. An empty catalog (no `providers` configured) has nothing to
 * check against, so any selection passes. Returns an error message naming
 * the bad value, or `null` when the selection is valid.
 */
export function validateModelSelection(
  providers: ProviderInstance[],
  selection: { instanceId: string; model: string; options?: { id: string; value: string | boolean }[] | undefined },
): string | null {
  if (providers.length === 0) return null
  const instance = providers.find((p) => p.instanceId === selection.instanceId)
  if (instance === undefined) return `unknown provider instance ${JSON.stringify(selection.instanceId)}`
  const model = instance.models.find((m) => m.model === selection.model)
  if (model === undefined) {
    return `unknown model ${JSON.stringify(selection.model)} for provider instance ${JSON.stringify(selection.instanceId)}`
  }
  return validateReasoningLevel(model, selection)
}

/** #804: an option that names the model's reasoning option must carry one of its listed levels. A model with no listed levels accepts any option. */
function validateReasoningLevel(
  model: { model: string; reasoning?: z.infer<typeof ReasoningSchema> | undefined },
  selection: { options?: { id: string; value: string | boolean }[] | undefined },
): string | null {
  const reasoning = model.reasoning
  if (reasoning === undefined || reasoning.levels.length === 0) return null
  const level = selection.options?.find((o) => o.id === reasoning.optionId)
  if (level === undefined || reasoning.levels.some((l) => l.id === level.value)) return null
  return `unknown reasoning level ${JSON.stringify(level.value)} for model ${JSON.stringify(model.model)} (levels: ${reasoning.levels.map((l) => l.id).join(', ')})`
}
