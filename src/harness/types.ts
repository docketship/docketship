// reqts/portable-loop.md (T-series): the narrow seam between docketship and the agent harness that runs a session (T3 Code today; Claude Code or an ACP agent later).
// Nothing in this file names a harness. An adapter under `src/harness/<kind>/` maps these calls onto one harness's API.

/** Where a person (or the host's `open`) goes to look at a session. The adapter picks the variant its harness has. */
export type OpenTarget =
  | { kind: 'url'; url: string }
  | { kind: 'command'; argv: readonly string[]; cwd?: string }
  | { kind: 'uri'; uri: string }

/** One model (or provider instance) the harness can run a session on. `id` is what `HarnessLaunchSpec.model.id` takes back. */
export interface ModelInfo {
  id: string
  label: string
  /** The harness's own name for the vendor or driver behind `id`. */
  provider: string
  enabled: boolean
}

export interface HarnessSession {
  id: string
  /** `running` while a run is active, `waiting` while a user-input request is pending, `idle` between runs, `settled` after `settle()`, `unknown` when the harness cannot tell. */
  status: 'running' | 'waiting' | 'idle' | 'settled' | 'unknown'
}

export interface HarnessLaunchSpec {
  /** The session id the caller wants; the harness reuses a session that already holds it. */
  sessionId: string
  title: string
  /** The first message of the session. */
  prompt: string
  /** The directory the session works in (a worktree). Absent: the harness's own default. */
  cwd?: string
  branch?: string
  /** `id` is a `ModelInfo.id`; `model` is the harness's model name within it. */
  model?: { id: string; model: string }
}

/** The answer to one pending question of a session: `answers` maps each question id to free text. */
export interface HarnessAnswer {
  requestId: string
  answers: Record<string, string>
}

/** One turn of a session (one `claude -p` process for Claude Code). `status` is `queued` until the turn starts, `running` while it runs, then how it ended (`cancelled`: the session settled before the turn started). */
export interface HarnessRun {
  runId: string
  /** 1 for the first turn, counting up. */
  ordinal: number
  status: 'queued' | 'running' | 'completed' | 'interrupted' | 'failed' | 'cancelled'
  /** When the turn was asked for (the prompt or message was sent). ISO 8601. */
  requestedAt: string
  /** What a failed turn reported (stderr, or the spawn error's message). */
  error?: string
}

/** A message the harness itself sent into the session. */
export interface HarnessMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  createdAt: string
}

/** What the harness knows about one session it holds or held: enough for the agent to report the session to the hub as a thread. */
export interface HarnessSessionSnapshot {
  id: string
  title: string
  cwd: string | null
  branch: string | null
  createdAt: string
  /** The time of the latest run change, message or settle. */
  updatedAt: string
  /** Set once `settle()` ran; null before. */
  settledAt: string | null
  runs: readonly HarnessRun[]
  messages: readonly HarnessMessage[]
}

export interface SessionHarness {
  /** `'t3'`, `'claude-code'`, `'acp'`: the adapter's name, for logs and records. */
  readonly kind: string
  listModels(): Promise<ModelInfo[]>
  start(spec: HarnessLaunchSpec): Promise<HarnessSession>
  send(sessionId: string, text: string): Promise<void>
  /** Stops the session's active run. Resolves false when no run was active. */
  interrupt(sessionId: string): Promise<boolean>
  answer(sessionId: string, answer: HarnessAnswer): Promise<void>
  /** Ends the session's work: the harness drains its own queue and marks the session settled. */
  settle(sessionId: string): Promise<void>
  /**
   * The sessions this harness holds: running, idle and recently settled ones. Optional: a harness whose backend keeps its own session store (T3's `statev2.sqlite`, read by
   * the agent's T3 reader) leaves it out, and the agent observes that harness through the backend. A harness without a store of its own (Claude Code) implements it, so the agent can report its sessions.
   */
  observe?(): Promise<HarnessSessionSnapshot[]>
  /** How to open the session; null when the harness cannot name a target yet (T3 before its environment id is known). */
  openTarget(sessionId: string): OpenTarget | null
}
