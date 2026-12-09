// T3 Code behind the `SessionHarness` seam (src/harness/types.ts). Everything T3-specific lives here: command ids, run ids, project ids, the `t3code://` link and T3's runtime and interaction modes.
import type { T3Client } from '../../t3/client.js'
import { threadUrl } from '../../t3/thread-index.js'
import type { HarnessAnswer, HarnessLaunchSpec, HarnessSession, ModelInfo, OpenTarget, SessionHarness } from '../types.js'

/** The calls the adapter makes; a test double defines only these. The optional ones are optional on `T3Client` too. */
export type T3HarnessClient = Pick<T3Client, 'launchThread' | 'dispatchMessage' | 'settleThread'> &
  Partial<Pick<T3Client, 'interruptRun' | 'respondRuntimeRequest' | 'threadShell' | 'serverConfigUsage'>>

export interface T3HarnessOptions {
  client: T3HarnessClient
  /** A fresh id for a command or message. */
  newId: () => string
  /** T3's own environment id for the `open` link; null until T3 has answered. */
  environmentId: () => string | null
  /** The T3 project id for a launch's `cwd` (T3 registers a directory as a project; the caller owns that lookup). */
  projectIdFor: (cwd: string | undefined) => Promise<string>
  /** The model a launch uses when its spec names none. */
  defaultModel: { instanceId: string; model: string }
  runtimeMode?: string
  interactionMode?: string
}

const DEFAULT_RUNTIME_MODE = 'full-access'

export function createT3Harness(options: T3HarnessOptions): SessionHarness {
  const { client } = options
  const requireCall = <T>(call: T | undefined, name: string): T => {
    if (call === undefined) throw new Error(`the T3 client has no ${name}`)
    return call
  }
  return {
    kind: 't3',
    async listModels(): Promise<ModelInfo[]> {
      const config = await requireCall(client.serverConfigUsage, 'serverConfigUsage')()
      return config.providers.map((p) => ({ id: p.instanceId, label: p.displayName ?? p.instanceId, provider: p.driver, enabled: p.enabled ?? true }))
    },
    async start(spec: HarnessLaunchSpec): Promise<HarnessSession> {
      const projectId = await options.projectIdFor(spec.cwd)
      const model = spec.model === undefined ? options.defaultModel : { instanceId: spec.model.id, model: spec.model.model }
      const base = {
        commandId: options.newId(),
        threadId: spec.sessionId,
        projectId,
        title: spec.title,
        modelSelection: model,
        runtimeMode: options.runtimeMode ?? DEFAULT_RUNTIME_MODE,
        interactionMode: options.interactionMode ?? 'default',
        messageId: options.newId(),
        text: spec.prompt,
      }
      const launched = await client.launchThread(spec.cwd !== undefined && spec.branch !== undefined ? { ...base, worktreePath: spec.cwd, branch: spec.branch } : base)
      return { id: launched.threadId, status: 'running' }
    },
    async send(sessionId, text) {
      await client.dispatchMessage({ commandId: options.newId(), threadId: sessionId, messageId: options.newId(), text })
    },
    async interrupt(sessionId) {
      const shell = await requireCall(client.threadShell, 'threadShell')()
      const thread = shell.threads.find((t) => t.id === sessionId)
      const runId = thread?.latestRunId
      // The shell's `status` is the latest run's status, so an idle or finished thread has a run id and nothing to stop.
      if (thread?.status !== 'running' || runId === undefined || runId === null) return false
      await requireCall(client.interruptRun, 'interruptRun')({ commandId: options.newId(), threadId: sessionId, runId })
      return true
    },
    async answer(sessionId, answer: HarnessAnswer) {
      await requireCall(client.respondRuntimeRequest, 'respondRuntimeRequest')({ commandId: options.newId(), threadId: sessionId, requestId: answer.requestId, answers: answer.answers })
    },
    async settle(sessionId) {
      await client.settleThread({ commandId: options.newId(), threadId: sessionId })
    },
    openTarget(sessionId): OpenTarget | null {
      const env = options.environmentId()
      return env === null ? null : { kind: 'uri', uri: threadUrl(env, sessionId) }
    },
  }
}
