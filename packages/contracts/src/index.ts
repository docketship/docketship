import { z } from 'zod'

/** The message schema version. Every message on the hub-agent link carries it; a change that breaks a reader bumps it. */
const V = z.literal(1)

/** T3 writes values like 2026-11-05T19:58:30.746Z. */
const Iso = z.iso.datetime({ offset: true })

/** T3's run statuses; mirrors `RUN_STATUSES` in `src/core/model.ts`. */
export const RUN_STATUSES = ['preparing', 'queued', 'starting', 'running', 'waiting', 'completed', 'interrupted', 'failed', 'cancelled', 'rolled_back'] as const

export const RunSchema = z.object({
  status: z.enum(RUN_STATUSES),
  ordinal: z.number(),
  requestedAt: Iso,
  runId: z.string().nullable(),
  error: z.string().nullable().optional(),
})

export const ThreadMessageSchema = z.object({
  id: z.string(),
  role: z.enum(['user', 'assistant', 'system']),
  createdAt: Iso,
  text: z.string(),
  streaming: z.boolean(),
  createdBy: z.string().nullable(),
})

/** docketship#3625: one question of the pending request with the options the thread offered; mirrors `OpenQuestionSchema` in `src/core/model.ts`. */
export const OpenQuestionSchema = z.object({
  question: z.string(),
  header: z.string(),
  multiSelect: z.boolean(),
  options: z.array(z.object({ label: z.string(), description: z.string() })),
})

/** `questions` is optional and additive (the link stays at `v: 1`): an agent that predates it sends the question text alone. */
export const OpenUserInputSchema = z.object({ text: z.string(), askedAt: Iso, questions: z.array(OpenQuestionSchema).optional() })

export const SubagentSchema = z.object({ status: z.string(), childThreadId: z.string().nullable() })

export const ScheduledTaskSchema = z.object({ id: z.string(), title: z.string(), threadId: z.string().nullable() })

export const ModelSelectionSchema = z.object({
  instanceId: z.string().min(1),
  model: z.string().min(1),
  options: z.record(z.string(), z.unknown()).optional(),
})

/** A PR a thread is linked to; mirrors `PullRequestLink` in `src/core/model.ts`. */
export const PullRequestLinkSchema = z.object({
  repo: z.string(),
  number: z.number(),
  source: z.enum(['manual', 'created', 'agent', 'stack', 'branch', 'stack-dismissed']),
})

/** A thread as the agent reads it from T3. Field names follow `ThreadFacts` (`src/core/model.ts`) and `RawThread` (`packages/agent/src/source/t3-source.ts`). */
export const ThreadSchema = z.object({
  threadId: z.string(),
  title: z.string(),
  projectId: z.string().nullable(),
  createdAt: Iso,
  /** Empty when T3 holds a thread row with no `updated_at`; the bridge's read keeps such a thread, so the link carries it. */
  updatedAt: Iso.or(z.literal('')),
  settledAt: Iso.nullable(),
  archivedAt: Iso.nullable(),
  deletedAt: Iso.nullable(),
  branch: z.string().nullable(),
  worktreePath: z.string().nullable(),
  parentThreadId: z.string().nullable(),
  runs: z.array(RunSchema),
  /** The newest messages only (the bridge reads 6 per thread). */
  messages: z.array(ThreadMessageSchema),
  openUserInput: OpenUserInputSchema.nullable(),
  subagents: z.array(SubagentSchema),
  /** Absent (#2256): the agent could not read T3's scheduled tasks, so it does not know; the hub's hand guard treats the thread as bound to a task. An agent that predates the fix sent `[]` for that case. */
  scheduledTasks: z.array(ScheduledTaskSchema).optional(),
  modelSelection: ModelSelectionSchema.nullable(),
  // Optional and additive (the link stays at `v: 1`): the `ThreadFacts` fields the hub's row derive reads. An agent that predates them omits them, and the hub reads each as absent.
  /** When the owner last opened the thread in T3. */
  lastVisitedAt: Iso.nullable().optional(),
  /** docketship#3231: when the owner pinned the thread in T3. Left out of the frame while null, so an unflagged thread keeps its digest. */
  pinnedAt: Iso.nullable().optional(),
  /** docketship#3231: when the owner marked the thread "Do not settle" in T3. Left out of the frame while null. */
  autoSettleDisabledAt: Iso.nullable().optional(),
  /** Additive (docketship#5286): whether any user message of a `dk.` thread was typed in a T3 client (`web`, `mobile`, `desktop`), or any of its runtime requests answered or approved, over all of them. Absent: the agent cannot tell, and the hub never sweeps the thread. */
  ownerTyped: z.boolean().optional(),
  /** Additive (docketship#5286): beside `ownerTyped: false`, the ids of the user messages after the first that the T3 server sent as the user. Absent: the hub never sweeps the thread. */
  serverUserMessages: z.array(z.string()).optional(),
  /** Additive (docketship#5398): when the owner last opened a `dk.` thread in T3; null until he has. Absent: the agent cannot tell, and the hub never sweeps a thread the owner launched, pressed on or replied to. */
  openedAt: z.string().nullable().optional(),
  /** Additive (docketship#5286): when the owner's T3 snooze of the thread ends. Left out of the frame while null. */
  snoozedUntil: z.string().nullable().optional(),
  /** `lineage.relationshipToParent`; a `subagent` never binds to a story. */
  relationshipToParent: z.string().nullable().optional(),
  pullRequests: z.array(PullRequestLinkSchema).optional(),
  /** The thread's newest `user_input` request, when T3 cancelled it. */
  cancelledUserInput: z.object({ text: z.string(), askedAt: z.string(), cancelledAt: z.string() }).nullable().optional(),
  /** The newest tool call still running (a shell command reads `Bash`). */
  openTool: z.object({ name: z.string(), since: z.string() }).nullable().optional(),
  /** Additive: count of local background tasks T3 holds for this thread (awaited commands/monitors, or open subagents; PR watches excluded). Omitted while 0 or unread. */
  pendingBackgroundTasks: z.number().int().positive().optional(),
  /** `updated_at` of the newest timeline item. */
  latestItemAt: z.string().nullable().optional(),
  /** Some finished assistant message of the thread, inside the message window or beyond it, carries a GOAL line. */
  goalLineSeen: z.boolean().optional(),
  /** The thread's `worktreePath` is absent on disk; `checkedOutAt` is another worktree that holds its branch. */
  /** `repoDir` (additive, #2232): the thread's project checkout, where git runs to restore the folder. */
  missingWorktree: z.object({ path: z.string(), checkedOutAt: z.string().nullable(), repoDir: z.string().nullable().optional() }).nullable().optional(),
  /**
   * Additive (#2256): whether T3 holds a pending runtime request for the thread (any kind, as the bridge's hand guard reads it). Absent: the agent did not read the requests, and the hub's hand guard
   * treats the thread as holding one. An agent that sends the field names `pending-requests` in its hello's `commandKinds`; the hub reads the flag only from such an agent.
   */
  pendingRequest: z.boolean().optional(),
  /**
   * Additive (docketship#2958): the newest `docketship_ask` block in the thread's messages, as the agent read it, with each field defaulting to empty here too, so a block that lacks one still arrives. The hub checks it (`src/core/ask.ts`
   * `checkAsk`); an agent that predates the field omits it, and the hub reads the thread as holding no typed ask.
   */
  openAsk: z.object({
    class: z.string().default(''),
    question: z.string().default(''),
    why: z.string().default(''),
    blocks: z.array(z.string()).default([]),
    options: z.array(z.object({ label: z.string().default(''), pros: z.string().default(''), cons: z.string().default(''), evidence: z.array(z.string()).default([]) })).default([]),
    pick: z.string().default(''),
  }).nullable().optional(),
})

const requestId = z.string().min(1)
const threadId = z.string().min(1)

// Agent to hub

/** `bootId` is new per agent process and `lastSeq` is the newest `changes` batch the agent holds, so the hub can tell an agent restart from a gap. */
export const HelloSchema = z.object({
  v: V,
  kind: z.literal('hello'),
  machineId: z.string(),
  agentVersion: z.string(),
  t3EnvironmentId: z.string().nullable(),
  bootId: z.string().min(1),
  lastSeq: z.number().int().nonnegative(),
  /** Additive and optional (#2072): the GitHub repos (`owner/name`, in the registry's spelling) this machine's registry tracks. An agent that predates it omits it. */
  registry: z.array(z.string()).optional(),
  /** Additive and optional (#2260): the hub-to-agent command kinds beyond the original set that this agent serves (`check`, `machine`). An agent that predates it omits it, and the hub sends it none of them. */
  commandKinds: z.array(z.string()).optional(),
  /** Additive and optional (#2687): this machine's tailnet IPv4 addresses (100.64.0.0/10). The hub maps a viewer's address to the machine, so `open` runs on the viewer's screen. An agent that predates it omits it. */
  tailnetAddresses: z.array(z.string()).optional(),
  /** Additive and optional (#3686): the absolute path of the `cli.js` this agent runs from. The hub names it after `node` in a brief for a thread on this machine. An agent that predates it omits it, and the hub names its own path. */
  cliPath: z.string().min(1).optional(),
})
/**
 * Additive (#2072), sent when the agent connects and then every few minutes. `registry` is the machine's registry GitHub repos (absent: the agent could not read it, and the hub keeps its last list). The ledger fields are read-only
 * copies of the machine's picker.db (`readLedger`): `launches` without adopted rows, `adopted` (thread id to subject key), `snoozes` and `automation`.
 * Each ledger record is loose here (the hub parses it with the bridge's own schemas and skips a record that fails); an agent that cannot read picker.db omits the fields.
 */
export const RegistrySchema = z.object({
  v: V,
  kind: z.literal('registry'),
  /** Absent when the agent could not read its registry this time; the hub keeps the list it holds. */
  registry: z.array(z.string()).optional(),
  launches: z.array(z.looseObject({ threadId: z.string(), subjectKey: z.string() })).optional(),
  adopted: z.record(z.string(), z.string()).optional(),
  snoozes: z.array(z.looseObject({ subjectKey: z.string() })).optional(),
  automation: z.array(z.looseObject({ threadId: z.string(), rule: z.string() })).optional(),
})
/** An agent that cannot serve a `resume` sends a snapshot with reason `resume-gap`; the first snapshot on a link has reason `connect`. */
export const SnapshotSchema = z.object({
  v: V,
  kind: z.literal('snapshot'),
  seq: z.number().int().nonnegative(),
  reason: z.enum(['connect', 'resume-gap']),
  threads: z.array(ThreadSchema),
})
/**
 * Additive (#2066): a snapshot of more than 100 threads travels as `parts` messages of one `seq` and `reason`, `part` counting from 0. The hub applies each part's
 * threads as it arrives and, when part `parts - 1` lands, drops the held threads no part carried. A hub that predates this message drops it as invalid and keeps what it held.
 */
export const SnapshotPartSchema = z.object({
  v: V,
  kind: z.literal('snapshot-part'),
  seq: z.number().int().nonnegative(),
  reason: z.enum(['connect', 'resume-gap']),
  part: z.number().int().nonnegative(),
  parts: z.number().int().min(2),
  threads: z.array(ThreadSchema),
}).refine((m) => m.part < m.parts, { message: 'part must be below parts' })
/** `seq` is one cursor per batch: the agent keeps its batches in order, and a `resume` replays the batches after `afterSeq`. */
export const ChangesSchema = z.object({
  v: V,
  kind: z.literal('changes'),
  seq: z.number().int().nonnegative(),
  threads: z.array(ThreadSchema),
  removedThreadIds: z.array(z.string()),
})
export const HealthSchema = z.object({ v: V, kind: z.literal('health'), ok: z.boolean(), t3Reachable: z.boolean(), detail: z.string().optional() })
/**
 * Additive (docketship#2292): the step a running `launch` has reached. `launch` starts on `worktree` (the hub names that step before it sends the command); the agent sends `thread` once its worktree
 * is ready and it calls T3. The hub shows the row's Starting label from it. A hub that predates this message drops it as invalid and keeps the command waiting.
 */
export const LaunchProgressSchema = z.object({ v: V, kind: z.literal('launch-progress'), requestId, step: z.enum(['worktree', 'thread']) })
/**
 * Additive (docketship#2292): the hub names the optional agent-to-hub messages it accepts, sent once after the hello of an agent that serves `welcome` (its hello's `commandKinds`). An agent sends
 * `launch-progress` only after a welcome that lists it, so a hub that predates the message never logs it as invalid.
 */
export const WelcomeSchema = z.object({
  v: V,
  kind: z.literal('welcome'),
  accepts: z.array(z.string()),
  /** Additive (docketship#3345): the one salt this hub gives every agent. An agent with no `usage-salt` file keys each account with it (`accountKeyOf`), so one account has one key on every machine. A hub that predates it, or one that could not read its store, sends none. */
  usageSalt: z.string().min(1).optional(),
})
/**
 * Additive (#2364): the samples an agent takes of its machine. One message carries one sample. `activity` is the once-a-minute thread-count entry the bridge appends to the shared `activity` stream;
 * `tokens` is a `cswap list` reading (the agent sends none when `cswap` is absent); `resources` is T3's host-resource reading. The agent sends `samples` only after a welcome that lists it.
 */
export const ActivitySampleSchema = z.object({
  host: z.string().min(1),
  /** Milliseconds since the epoch. */
  t: z.number(),
  running: z.number().int().nonnegative(),
  opened: z.number().int().nonnegative(),
  closed: z.number().int().nonnegative(),
  paused: z.number().int().nonnegative(),
})
/** One per-model usage line of an account (#3313); mirrors `ModelUsage` in `src/tokens/cswap-parse.ts`. */
export const TokenModelSampleSchema = z.object({ name: z.string().min(1), usedPct: z.number(), resetAt: z.string().nullable() })
/** One account of a `cswap list` reading; mirrors `ParsedAccount` in `src/tokens/cswap-parse.ts`. The email and org name are dropped before the agent sends it. */
export const TokenAccountSampleSchema = z.object({
  index: z.number().int(),
  /** Additive (docketship#3313): `accountKeyOf(email, install salt)`, a 16-character hex id that holds no part of the email. An agent that predates it sends none; the hub then keys the account by machine and index. */
  key: z.string().min(1).optional(),
  fiveHourUsedPct: z.number().nullable(),
  sevenDayUsedPct: z.number().nullable(),
  resetAt: z.string().nullable(),
  /** Additive (docketship#3313): ISO time the 7d window resets. An older agent sends none, which reads as null. */
  sevenDayResetAt: z.string().nullable().default(null),
  /** Additive (docketship#3313): the per-model lines. An older agent sends none, which reads as an empty list. */
  models: z.array(TokenModelSampleSchema).default([]),
  needsLogin: z.boolean(),
  lastSeenAt: z.string().nullable(),
})
export const TokenSampleSchema = z.object({
  at: Iso,
  /** Additive (docketship#3313): the agent's machine. The hub also knows it from the link, and keys the readings by it when an account has no `key`. */
  machineId: z.string().min(1).optional(),
  accounts: z.array(TokenAccountSampleSchema).min(1),
})
/** docketship#3448: one window of a T3 account reading; mirrors `UsageWindow` in `src/usage/provider.ts`. */
export const T3AccountWindowSchema = z.object({
  name: z.enum(['5h', '7d', '7d-model']),
  label: z.string().optional(),
  usedPct: z.number(),
  resetAt: z.string().nullable(),
})
/** docketship#3448: one authenticated T3 Claude instance. `accountKey` is `identityKeyOf(email, workspaceId, salt)`: 16 hex characters that hold no part of the email. */
export const T3AccountSampleSchema = z.object({
  instanceId: z.string().min(1),
  accountKey: z.string().regex(/^[0-9a-f]{16}$/),
  plan: z.string().nullable(),
  checkedAt: z.string().nullable(),
  windows: z.array(T3AccountWindowSchema),
})
/** docketship#3448: a T3 Claude instance that is not signed in, with T3's message (every `@`-bearing word replaced by the agent). */
export const SignInProblemSampleSchema = z.object({ instanceId: z.string().min(1), message: z.string().nullable() })
/** docketship#3448: one machine's read of T3's Claude instances, sent every 5 minutes. Additive: an agent that predates it sends none. Holds no email. */
export const AccountsSampleSchema = z.object({
  at: Iso,
  machineId: z.string().min(1).optional(),
  accounts: z.array(T3AccountSampleSchema),
  signInProblems: z.array(SignInProblemSampleSchema),
  /** The owner, 2026-11-25: every enabled T3 provider instance besides the Claude logins, with T3's state and message. Additive: an older agent sends none. */
  providers: z.array(z.object({ instanceId: z.string().min(1), driver: z.string().min(1), name: z.string(), status: z.string().nullable(), message: z.string().nullable() })).optional(),
})
/** docketship#3460: one OpenRouter key a machine reads. `accountKey` is `openRouterKeyOf(key identity, salt)`: 16 hex characters that hold no part of the key or its label. */
export const OpenRouterKeySampleSchema = z.object({
  accountKey: z.string().regex(/^[0-9a-f]{16}$/),
  spendUsd: z.number(),
  remainingUsd: z.number(),
  resetsAt: z.string().nullable(),
})
/** docketship#3460: one machine's read of its OpenRouter key (the model-select lane's `OPENROUTER_API_KEY`), sent every 5 minutes. Additive: an agent that predates it sends none. Holds no key. */
export const OpenRouterSampleSchema = z.object({
  at: Iso,
  machineId: z.string().min(1).optional(),
  keys: z.array(OpenRouterKeySampleSchema).min(1),
})
/** One window of an Antigravity quota pool (`agy usage --json`). */
export const AntigravityWindowSchema = z.object({
  name: z.enum(['5h', '7d']),
  usedPct: z.number(),
  resetAt: z.string().nullable(),
})
/** One Antigravity quota group a machine reads (`Gemini Models`, `Claude and GPT models`). `accountKey` is `antigravityKeyOf(groupId, salt)`: 16 hex characters. */
export const AntigravityGroupSampleSchema = z.object({
  accountKey: z.string().regex(/^[0-9a-f]{16}$/),
  groupId: z.string().min(1),
  label: z.string().min(1),
  windows: z.array(AntigravityWindowSchema).min(1),
})
/** One machine's read of `agy usage --json`, sent every 5 minutes when `agy` is installed. Additive: an agent that predates it sends none. */
export const AntigravitySampleSchema = z.object({
  at: Iso,
  machineId: z.string().min(1).optional(),
  groups: z.array(AntigravityGroupSampleSchema).min(1),
})
/** docketship#5026: one completed turn of a Claude thread, as T3 records it: `id` is T3's provider turn id, `instanceId` the provider instance it ran on, `at` when it completed, and `tokens` its weighted token count (see `weightedTokens`). */
export const ThreadUsageTurnSchema = z.object({
  id: z.string().min(1),
  threadId: z.string().min(1),
  instanceId: z.string().min(1),
  at: Iso,
  tokens: z.number().nonnegative(),
})
/** docketship#5026: the Claude turns one machine completed since its last sample, sent every 5 minutes. Additive: an agent that predates it sends none. The agent repeats the last hour of turns in each sample and the hub keys turns by `id`, so a turn the hub missed arrives again and a repeat changes nothing. */
export const ThreadUsageSampleSchema = z.object({
  at: Iso,
  machineId: z.string().min(1).optional(),
  turns: z.array(ThreadUsageTurnSchema).min(1),
})
/** docketship#3020: macOS memory pressure from `sysctl -n kern.memorystatus_vm_pressure_level` (1 normal, 2 warn, 4 critical). */
export const MemoryPressureSchema = z.enum(['normal', 'warn', 'critical'])
export type MemoryPressure = z.infer<typeof MemoryPressureSchema>
/** T3's `server.getHostResources` answer; mirrors `HostResourcesSnapshot` in `src/t3/rpc.ts`. */
export const HostResourcesSampleSchema = z.object({
  sampledAt: z.number(),
  cpuUtilization: z.number().nullable(),
  cpuCount: z.number(),
  availableMemoryBytes: z.number(),
  totalMemoryBytes: z.number(),
  /** Additive (docketship#2500): the machine's 1-minute load average (`os.loadavg()[0]`), which the hub's launch gate reads. An agent that predates it sends none; the hub then holds nothing for that machine. */
  loadOne: z.number().nonnegative().optional(),
  /** Additive (docketship#3005): the share of CPU time not idle over the agent's last 60 s, from `os.cpus()` tick deltas; 0 is idle, 1 is every core busy. The hub's launch gate admits on it when present and falls back to load per core when absent. */
  cpuBusy: z.number().min(0).max(1).optional(),
  /** Additive (docketship#3020): the kernel's memory pressure level, which the hub's launch gate admits on while present; it falls back to the free-byte floor when absent (an older agent, or a host without the sysctl). */
  memoryPressure: MemoryPressureSchema.optional(),
})
export const SamplesSchema = z
  .object({ v: V, kind: z.literal('samples'), activity: ActivitySampleSchema.optional(), tokens: TokenSampleSchema.optional(), resources: HostResourcesSampleSchema.optional(), accounts: AccountsSampleSchema.optional(), openrouter: OpenRouterSampleSchema.optional(), antigravity: AntigravitySampleSchema.optional(), threadUsage: ThreadUsageSampleSchema.optional() })
  .refine((m) => m.activity !== undefined || m.tokens !== undefined || m.resources !== undefined || m.accounts !== undefined || m.openrouter !== undefined || m.antigravity !== undefined || m.threadUsage !== undefined, { message: 'a samples message carries at least one sample' })
export const ERROR_CODES = ['not-found', 't3-unreachable', 'invalid', 'conflict', 'internal'] as const
/**
 * The launch record an agent holds for a `launch` it ran (docketship#2231), as the bridge's ledger row: the in-flight fields (`attempts`, `attemptedAt`, `sentAt`, `step`) and the failure
 * fields. The hub writes it to the shared `launch` set. Additive: a reply without it leaves the hub to write the record from the command.
 */
export const LaunchReportSchema = z.object({
  threadId: z.string().min(1),
  subjectKey: z.string().min(1),
  kind: z.string().min(1),
  commandId: z.string().nullable(),
  branch: z.string().nullable(),
  createdAt: z.string(),
  attemptedAt: z.string(),
  sentAt: z.string().nullable(),
  attempts: z.number().int().nonnegative(),
  step: z.enum(['worktree', 'thread']),
  errorCode: z.string().nullable(),
  errorText: z.string().nullable(),
})
/** A `launch` reply carries `{ threadId }` and, since docketship#2231, the `launch` record; every other command replies `{}`. */
/** Additive (#2255): a `settle` reply carries `archived: true` when the agent archived the thread after settling it. */
/** Additive (docketship#2315): a `worktree-clear` reply carries `worktreeClear`, true when the probed path holds no directory git does not register. */
/** Additive (#2255): a `stop-wakes` reply carries `notes`, one line per scheduled task deleted or PR watch stopped, and per failure. */
/** Additive (#2232): a `retire` reply carries `dismiss`, the candidate launch threads the agent found with no live thread and no worktree on their branch. */
/**
 * Additive (#2260): a `check` reply carries `check`, the result of the run. `sha` is the commit the run was at (null when the run never started: no `cmd:` items, an unmerged PR);
 * `comment` is the run's comment body, which a post-merge run leaves for the hub to post.
 */
export const CheckReportSchema = z.object({
  passed: z.boolean(),
  code: z.number().int(),
  sha: z.string().nullable(),
  description: z.string(),
  comment: z.string().nullable(),
  closingIssueNumbers: z.array(z.number().int()),
  /** #2352: true when the PR had no `cmd:` or `journey:` items, so there was nothing to run. A post-merge run records `none` for it. */
  noItems: z.boolean().optional(),
  /** docketship#3877: true when the run judged a body untrusted and ran no command. A done-check run records `untrusted body` for it. */
  untrusted: z.boolean().optional(),
  /** docketship#4415: true when a post-merge run is not green only because `post-deploy` items wait on the owner's deploy. The run records `waiting` for it. */
  awaitsDeploy: z.boolean().optional(),
  /** docketship#4643: true when a post-merge run is red and every red item is a `post-deploy` item. The hub records `waiting` for it while its own build lacks the merge sha, `failed` otherwise. */
  postDeployOnly: z.boolean().optional(),
  /** docketship#4797: set when a post-merge run is red and every red item reads a variable the runner does not have. On a deployed merge the hub records `unset-variable` and sends no further run. */
  unsetVariableItems: z.array(z.object({ item: z.string(), reason: z.string() })).optional(),
  /** docketship#167: a `looks-done` run's findings, as Done-when item texts: `passing` and `failing` are the items it ran, `notRun` the items it left unrun, `ownerOpen` the `owner:` items no one accepted. */
  looksDone: z.object({ passing: z.array(z.string()), failing: z.array(z.string()), notRun: z.array(z.string()), ownerOpen: z.array(z.string()) }).optional(),
})
// docketship#4012: the journey run, in its own block.
/** A `journey-run` reply's run: `sha` is the commit the run's scratch checkout held, `ms` the run's time and `buildMs` the build's (0 for a run that reused its sha's build). */
export const JourneyReportSchema = z.object({ ref: z.string(), sha: z.string().regex(/^[0-9a-f]{40}$/), ok: z.boolean(), detail: z.string(), ms: z.number(), buildMs: z.number() })
// docketship#4089: the verify command's report, in its own block.
/**
 * One verify run, as the agent saw it. `sha` is the worktree's HEAD when the command ran; `code` is the exit code, or null when the command timed out, was killed or did not run (`sameHead`). `tail` is the last 40 lines of
 * stdout and stderr, and `cutLines` the lines dropped before them, so a command that prints megabytes leaves a small reply. `sameHead` is true when the worktree's HEAD equals the command's `previousSha`: the agent ran nothing.
 */
export const VerifyReportSchema = z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/), code: z.number().int().nullable(), timedOut: z.boolean(), tail: z.string(), cutLines: z.number().int().nonnegative(), sameHead: z.boolean().optional() })
export const ReplyResultSchema = z.object({ /** Additive (docketship#4089): a `verify` reply carries `verify`, the run. */ verify: VerifyReportSchema.optional(), /** Additive (docketship#4012): a `journey-run` reply carries `journey`, the run. */ journey: JourneyReportSchema.optional(), threadId: z.string().min(1).optional(), launch: LaunchReportSchema.optional(), dismiss: z.array(z.string()).optional(), check: CheckReportSchema.optional(), notes: z.array(z.string()).optional(), archived: z.boolean().optional(), worktreeClear: z.boolean().optional(), /** Additive (docketship#3811): a `worktree-dirty` reply carries `worktreeDirty`, true when the worktree that holds the asked branch has uncommitted edits; false for a branch no worktree holds. */ worktreeDirty: z.boolean().optional(), /** Additive (docketship#5328): a `worktrees-dirty` reply carries `dirtyBranches`, the asked branches whose worktree has uncommitted edits; a branch no worktree holds is not listed. */ dirtyBranches: z.array(z.string()).optional(), /** Additive (#2361): a `machine` reply carries the answer body of the op, the shape the bridge's route of the same name answers. */ machine: z.record(z.string(), z.unknown()).optional(), /** Additive (#2428): a `receipt` reply carries the id of the user message T3 holds for the asked `messageId`, or null when T3 holds none. */ receipt: z.string().nullable().optional(), /** Additive (docketship#4221): a `digest` reply carries the thread's digest, at most 6 KB; empty when the thread has nothing to learn from. */ digest: z.string().optional() })
export const ReplySchema = z.discriminatedUnion('ok', [
  z.object({ v: V, kind: z.literal('reply'), requestId, ok: z.literal(true), result: ReplyResultSchema }),
  z.object({ v: V, kind: z.literal('reply'), requestId, ok: z.literal(false), error: z.object({ code: z.enum(ERROR_CODES), message: z.string(), /** Additive (docketship#2292): what T3 did with the command the agent sent it, so the hub records a rejection (`t3-rejected`) apart from an unknown failure. */ /** Additive (docketship#4467): `unknown` says T3 may have run the command (a timeout, a dropped socket), so the hub records no failure for a launch. */ outcome: z.enum(['rejected', 'unreachable', 'unknown']).optional() }) }),
])

// Hub to agent

export const ResumeSchema = z.object({ v: V, kind: z.literal('resume'), afterSeq: z.number().int().nonnegative() })
export const LaunchSchema = z.object({
  v: V,
  kind: z.literal('launch'),
  requestId,
  /** The T3 project id. Absent when `worktree.prepare` is set: the agent then finds the project of `prepare.repo`'s checkout in its own T3, and registers it when T3 has none (docketship#2231). */
  projectId: z.string().min(1).optional(),
  title: z.string(),
  brief: z.string(),
  modelSelection: ModelSelectionSchema.optional(),
  runtimeMode: z.string().optional(),
  interactionMode: z.enum(['default', 'plan']).optional(),
  worktree: z.discriminatedUnion('strategy', [
    z.object({ strategy: z.literal('none') }),
    z.object({
      strategy: z.literal('new'),
      baseBranch: z.string().optional(),
      branch: z.string().optional(),
      /** docketship#2231: set, the agent prepares the worktree on this machine as the bridge does (worktree, thread marker, reuse, quarantine); absent, T3 makes it. `id` and `title` name the worktree directory. */
      prepare: z
        .object({
          repo: z.string().min(1),
          id: z.string().min(1),
          title: z.string(),
          branchPrefix: z.string().min(1),
          ladderId: z.string().optional(),
          /** A Fix's named worktree (`WorktreeTarget`): the PR's own head branch (`remote`) or a branch from an env sha (`from`). */
          target: z.object({ branch: z.string().min(1), dirName: z.string().min(1), remote: z.boolean().optional(), from: z.string().optional() }).optional(),
        })
        .optional(),
    }),
    z.object({ strategy: z.literal('existing'), path: z.string() }),
  ]),
  /** docketship#2231: the thread id the hub chose (a `dk.` id for the subject); absent, the agent makes one. */
  threadId: z.string().min(1).optional(),
  /** docketship#2231: names the launch record the agent reports in its reply. */
  launch: z.object({ subjectKey: z.string().min(1), kind: z.string().min(1) }).optional(),
  /** Additive (docketship#4108): `container` starts the thread's container on this machine after the worktree is prepared and ends the brief with its Sandbox line. Absent: no container. */
  sandbox: z.literal('container').optional(),
})
/** `modelSelection`: the model the message runs with. Absent leaves the thread on its model. Additive (#2228): an agent that predates it ignores the field. */
/** Additive (#2256): `commandId` and `messageId` are the ids the hub chose for the T3 dispatch, so a resend of one record carries the same ids and T3 dedupes it. Absent: the agent uses the requestId and a new id. */
export const MessageSchema = z.object({ v: V, kind: z.literal('message'), requestId, threadId, text: z.string(), modelSelection: ModelSelectionSchema.optional(), commandId: z.string().min(1).optional(), messageId: z.string().min(1).optional() })
/** `parked`: whether the thread's story is parked for a decision, when the hub knows. Absent means unknown, and the agent then leaves the thread unarchived (docketship#2148). */
/** `launched`: whether docketship launched the thread (a launch record in the hub's merged ledger that is not `adopted`), when the hub knows. Absent means unknown, and the agent then leaves the thread unarchived. */
export const SettleSchema = z.object({ v: V, kind: z.literal('settle'), requestId, threadId, parked: z.boolean().optional(), launched: z.boolean().optional(), /** Additive (#2255): the automation rule that settled the thread; the archive rule applies for it. Absent: `settle-row`. */ rule: z.string().optional() })
/** docketship#2685: the text answers the thread's open question (T3 `runtime-request.respond`) when it has one, and is dispatched as a message when it has none. A `message` to a thread with an open question queues behind it and the thread never sees it. */
export const AnswerSchema = z.object({ v: V, kind: z.literal('answer'), requestId, threadId, text: z.string() })
export const InterruptSchema = z.object({ v: V, kind: z.literal('interrupt'), requestId, threadId })
export const DeleteSchema = z.object({ v: V, kind: z.literal('delete'), requestId, threadId })
/** Bring the thread up on the machine's screen. Additive (#2687): `environmentId` is the T3 environment of the machine that holds the thread, when the viewer's machine opens it; absent, the agent uses its own. */
export const OpenSchema = z.object({ v: V, kind: z.literal('open'), requestId, threadId, environmentId: z.string().min(1).optional() })

// #2232: the local-worktree commands, in their own block.
/** Recreate the thread's missing worktree folder from its branch (`git worktree add`). Fails `conflict` when the worktree is intact, the branch is gone, or another worktree holds it. */
export const RestoreSchema = z.object({ v: V, kind: z.literal('restore'), requestId, threadId })
/**
 * Settle the thread whose worktree is gone and name the orphan launches. `candidates` are the subject's undismissed launches that this machine's picker.db reported (thread id, branch, and `machineId` of the reporting machine; the agent never names one tagged for another machine); the reply's `dismiss` lists those with no live
 * thread on this agent and no worktree on their branch. The agent writes no picker.db, so the hub dismisses the records in the shared launch set.
 */
export const RetireSchema = z.object({ v: V, kind: z.literal('retire'), requestId, threadId, candidates: z.array(z.object({ threadId: z.string().min(1), branch: z.string().nullable(), machineId: z.string().optional() })).optional() })

// #2260: the check command, in its own block.
/**
 * Run a repo's done-check at a commit, on the machine that holds the checkout. The message names no command: the agent reads the `cmd:` items from the PR's closing stories itself
 * (the bridge's own done-check, which refuses writes and recursion), in the checkout its registry maps `repo` to. `done-check` runs at the PR head `sha`; `post-merge` at the merge commit `sha`.
 */
/** `owner/name`: each segment is word characters, `.` and `-`, does not start with `-`, and is not only dots. */
const REPO_RE = /^(?!-)(?!\.+\/)[A-Za-z0-9_.-]+\/(?!-)(?!\.+$)[A-Za-z0-9_.-]+$/
export const CheckSchema = z.object({
  v: V,
  kind: z.literal('check'),
  requestId,
  /** docketship#4685: `batch-check` runs the `checks.batch` checks of a merge batch's candidate `sha` (`pr` is a PR of the batch) and posts them as commit statuses; the reply's `passed` is the batch's own verdict. */
  check: z.enum(['done-check', 'post-merge', 'batch-check', 'looks-done']),
  /** docketship#167: for `looks-done`, the number of the open story whose Done-when the agent dry-runs at the merge commit `sha` of `pr`; the run writes nothing to GitHub. Other checks carry none. */
  story: z.number().int().positive().optional(),
  repo: z.string().regex(REPO_RE),
  /** The story's project, by its registry name (never a path), so the agent runs in the checkout the bridge would. Absent: the first registry project of `repo`. */
  project: z.string().regex(/^[^/\\\0]+$/).refine((name) => name !== '.' && name !== '..', { message: 'project is a registry name, not a path' }).optional(),
  pr: z.number().int().positive(),
  sha: z.string().regex(/^[0-9a-f]{40}$/),
})

// docketship#2855: the check abort, in its own block.
/**
 * Abort the done-check run of `repo`#`pr` at `sha` that this agent is running. The hub sends it when its own limit on the run fires: the agent's limit starts when the `check` command arrives, which is after the hub's, so
 * the hub's limit fires first. The agent kills the run's commands, removes its scratch worktree, and answers the `check` command with `internal`. A run that is not in flight is a no-op, and the reply is ok either way.
 */
export const CheckAbortSchema = z.object({ v: V, kind: z.literal('check-abort'), requestId, repo: z.string().regex(REPO_RE), pr: z.number().int().positive(), sha: z.string().regex(/^[0-9a-f]{40}$/) })

// #2361: the machine command, in its own block.
/**
 * The machine-local facts and writes the bridge's setup, theme and settings routes serve. The agent runs the op on its own machine with the bridge's own readers and setup service, and replies with the
 * `machine` body the bridge's route answers: `t3-theme` `{ theme }`, `host-appearance` `{ appearance }`, `tailnet-access` the tailnet addresses, `theme-reported-at` `{ reportedAt }`, `theme-css` `{ css }`,
 * `theme-sync` `{ threadId }`, `theme-report` `{ ok }` or `{ ok: false, status, error }`, `setup` the step state, `setup-repos`, `setup-repo-setup`, `setup-choices`, `setup-sign-in` and `setup-first-view`
 * the answers of the matching `/api/setup` writes, and (docketship#3321) `probe` `{ t3, load, freeMemMb }`: `t3` is `ok` when T3 answered its host-resource read and `error` when it did not, `load` the 1-minute load average, `freeMemMb` the free memory in MB (null when neither T3 nor the host reads it). `body` is the request body of the write; the agent validates it. A failure replies `invalid` (a bad body), `conflict` (a sign-in that cannot start) or `internal`.
 */
export const MACHINE_OPS = ['t3-theme', 'host-appearance', 'tailnet-access', 'theme-reported-at', 'theme-css', 'theme-sync', 'theme-report', 'setup', 'setup-repos', 'setup-repo-setup', 'setup-choices', 'setup-sign-in', 'setup-first-view', 'probe'] as const
export type MachineOp = (typeof MACHINE_OPS)[number]
export const MachineSchema = z.object({ v: V, kind: z.literal('machine'), requestId, op: z.enum(MACHINE_OPS), body: z.unknown().optional() })

// docketship#2315: the worktree probe, in its own block.
/**
 * Whether the worktree path a launch of this option would use is clear on the machine that holds the repo's checkout: true when the path holds no directory git does not register (the bridge's
 * `worktreeClearIds`). The message names the option the launch used (`repo`, `id`, `title`, `ladderId`); the agent derives the path from its own registry checkout and never takes a path. It changes nothing on disk.
 */
export const WorktreeClearSchema = z.object({ v: V, kind: z.literal('worktree-clear'), requestId, repo: z.string().regex(REPO_RE), id: z.string().min(1), title: z.string(), ladderId: z.string().min(1).optional() })

// docketship#4089: the verify command, in its own block.
/**
 * Run a repo's `verify` command in the worktree that holds `branch`, on the machine that holds the repo's checkout, and answer its exit code and output tail (`VerifyReportSchema`). The agent finds the worktree with
 * `git worktree list --porcelain` in its own registry checkout and never takes a path. `cmd` is the repo's `verify.cmd` from its default branch's file; `timeoutMs` ends the run. `previousSha`, when it equals the worktree's HEAD, answers `sameHead` without a run.
 * A branch no worktree holds fails `not-found`.
 */
export const VerifySchema = z.object({ v: V, kind: z.literal('verify'), requestId, repo: z.string().regex(REPO_RE), branch: z.string().min(1), cmd: z.string().min(1), timeoutMs: z.number().int().positive(), previousSha: z.string().regex(/^[0-9a-f]{40}$/).optional() })

// docketship#3811: the worktree-dirty probe, in its own block.
/**
 * Whether the worktree that holds `branch` on the machine that holds the repo's checkout has uncommitted edits (`git status --porcelain` is not empty, untracked files included). The agent finds the worktree
 * with `git worktree list --porcelain` in its own registry checkout and never takes a path; a branch no worktree holds is clean. It changes nothing on disk.
 */
export const WorktreeDirtySchema = z.object({ v: V, kind: z.literal('worktree-dirty'), requestId, repo: z.string().regex(REPO_RE), branch: z.string().min(1) })

// docketship#5328: the worktree-dirty probe for many branches of one repo, in its own block.
/**
 * The `worktree-dirty` question for every branch in `branches` of one repo in one command: `dirtyBranches` in the reply lists the branches whose worktree has uncommitted edits. The agent runs
 * `git worktree list --porcelain` once and `git status --porcelain` once per held worktree; a branch no worktree holds is clean and is not listed. It changes nothing on disk.
 */
export const WorktreesDirtySchema = z.object({ v: V, kind: z.literal('worktrees-dirty'), requestId, repo: z.string().regex(REPO_RE), branches: z.array(z.string().min(1)).min(1).max(500) })

// #2255: the settle-time cleanup, in its own block.
/** Delete each check-back bound to the thread (a task an agent scheduled that is not a webhook; docketship#4458) and stop the watch on each PR the thread links (a `branch` link is T3's guess and is skipped). `pr` limits the watch stop to that PR and deletes no task, since the thread stays unsettled. A failure is a note in the reply, never an error: the settle it follows already happened. */
export const StopWakesSchema = z.object({ v: V, kind: z.literal('stop-wakes'), requestId, threadId, pr: z.object({ repo: z.string().min(1), number: z.number().int().positive() }).optional() })

// docketship#2685: the question dismissal, in its own block.
/** Dismiss every pending user-input request of the thread through T3's `thread.user-input.dismiss`. A thread with an open question holds any message sent to it in a queue that never starts, so a settle of a thread whose story closed dismisses the question first. The reply's `notes` name each request dismissed, or say none was pending. */
export const DismissQuestionSchema = z.object({ v: V, kind: z.literal('dismiss-question'), requestId, threadId })

// #2428: the receipt read, in its own block.
/** Ask whether T3 holds the user message `messageId` on the thread. The reply's `receipt` is that message's id, or null. The hub's message class sends a wake only after it reads this back. */
export const ReceiptSchema = z.object({ v: V, kind: z.literal('receipt'), requestId, threadId, messageId: z.string().min(1) })

// docketship#4012: the journey run, in its own block.
/**
 * Run one journey of the feature map at one commit on the machine that holds the docketship checkout (`docketship swarm`). The agent checks the sha out in a scratch worktree of its registry checkout, builds it once per sha,
 * reads the sandbox page and runs the journey on it, then replies with `journey`. A ref the feature map at the sha does not hold fails `not-found` and builds nothing; a failed checkout, build or page read fails `internal`.
 * The agent runs at most two at once and later commands wait their turn.
 */
export const JourneyRunSchema = z.object({ v: V, kind: z.literal('journey-run'), requestId, ref: z.string().regex(/^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/), sha: z.string().regex(/^[0-9a-f]{40}$/) })

// docketship#4221: the thread digest, in its own block.
/**
 * Ask for the digest of a settled thread (reqts/lessons.md § Curator, step 1). The agent that holds the thread reads its transcript from T3 and replies with `digest`: the user messages after the first, each failed tool call
 * with its first error line, and each `docketship:` line, capped at 6 KB. It calls no model and sends no transcript; an empty digest means the thread has nothing to learn from. A thread the agent does not hold fails `not-found`.
 */
export const DigestSchema = z.object({ v: V, kind: z.literal('digest'), requestId, threadId })

export const AgentToHubSchema = z.discriminatedUnion('kind', [HelloSchema, SnapshotSchema, SnapshotPartSchema, ChangesSchema, HealthSchema, ReplySchema, RegistrySchema, LaunchProgressSchema, SamplesSchema])
export const HubToAgentSchema = z.discriminatedUnion('kind', [ResumeSchema, LaunchSchema, MessageSchema, AnswerSchema, SettleSchema, InterruptSchema, DeleteSchema, OpenSchema, RestoreSchema, RetireSchema, CheckSchema, CheckAbortSchema, VerifySchema, StopWakesSchema, DismissQuestionSchema, MachineSchema, WorktreeClearSchema, WorktreeDirtySchema, WorktreesDirtySchema, ReceiptSchema, JourneyRunSchema, DigestSchema, WelcomeSchema])
export const AgentLinkMessageSchema = z.discriminatedUnion('kind', [
  HelloSchema, SnapshotSchema, SnapshotPartSchema, ChangesSchema, HealthSchema, ReplySchema, RegistrySchema, LaunchProgressSchema, SamplesSchema,
  ResumeSchema, LaunchSchema, MessageSchema, AnswerSchema, SettleSchema, InterruptSchema, DeleteSchema, OpenSchema, RestoreSchema, RetireSchema, CheckSchema, CheckAbortSchema, VerifySchema, StopWakesSchema, DismissQuestionSchema, MachineSchema, WorktreeClearSchema, WorktreeDirtySchema, WorktreesDirtySchema, ReceiptSchema, JourneyRunSchema, DigestSchema, WelcomeSchema,
])

export type AgentToHubMessage = z.infer<typeof AgentToHubSchema>
export type HubToAgentMessage = z.infer<typeof HubToAgentSchema>
export type AgentLinkMessage = z.infer<typeof AgentLinkMessageSchema>
export type AgentLinkThread = z.infer<typeof ThreadSchema>
export type CheckReport = z.infer<typeof CheckReportSchema>
export type JourneyReport = z.infer<typeof JourneyReportSchema>
export type ActivitySample = z.infer<typeof ActivitySampleSchema>
export type TokenSample = z.infer<typeof TokenSampleSchema>
export type AccountsSample = z.infer<typeof AccountsSampleSchema>
export type OpenRouterSample = z.infer<typeof OpenRouterSampleSchema>
export type AntigravitySample = z.infer<typeof AntigravitySampleSchema>
export type ThreadUsageSample = z.infer<typeof ThreadUsageSampleSchema>
export type HostResourcesSample = z.infer<typeof HostResourcesSampleSchema>

export * from './frame.ts'
export * from './done-check-claim.ts'
export * from './waiting-on.ts'
export * from './fix-note-text.ts'
export * from './hub-answer-text.ts'
export * from './fix-note.ts'
