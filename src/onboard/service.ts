import { z } from 'zod'
import { relayLogin as defaultRelayLogin, type RelayLoginOptions } from '../github-app/relay-login.js'
import { errorMessage } from '../util/errors.js'
import { recordChoice } from './choices.js'
import { applyFirstView, applyRepoSetup, applyRepos, detectAll, repoEvents, resumeAt, SetupRequestError } from './steps.js'
import type { OnboardContext, RepoApplyResult, StepId, StepReport } from './types.js'

// #2361: the setup routes' logic without a web framework, so the bridge's `/api/setup` (routes.ts) and the agent's `machine` command (packages/agent/src/machine-ops.ts) run one implementation.
// A failure carries the HTTP status the bridge answers it with; the hub maps it to its own error.

export interface SetupDeps {
  ctx: OnboardContext
  /** The bridge's preference store; the first-view step writes `picker.view`. */
  prefs?: { all(): Record<string, string>; set(key: string, value: string): void | Promise<void> }
  /** Seam for the relay device flow; tests replace it. */
  relayLogin?: (opts: RelayLoginOptions) => Promise<{ login: string }>
}

/** A request the setup service refuses: `status` is the bridge's answer (400 a bad body, 409 a sign-in that cannot start, 502 a GitHub or relay failure). */
export class SetupError extends Error {
  override name = 'SetupError'
  constructor(
    readonly status: 400 | 409 | 502,
    message: string,
  ) {
    super(message)
  }
}

const ReposBody = z.object({ repos: z.array(z.string().min(1)).min(1) })
const SetupBody = z.object({
  rows: z.array(z.object({ repo: z.string().min(1), label: z.boolean(), epic: z.object({ doneWhen: z.string().trim().min(1) }).optional() })),
})
const ChoicesBody = z.object({ declinedApp: z.string().min(1).optional(), untracked: z.string().min(1).optional() })

/** The body of `GET /api/setup`. */
interface SetupState {
  steps: StepReport[]
  resumeAt: StepId | null
  tiers: Record<string, number>
  signIn: { pending: boolean; error: string | null }
}

export interface SetupService {
  state(): Promise<SetupState>
  applyRepos(body: unknown): Promise<{ added: string[] }>
  applyRepoSetup(body: unknown): Promise<{ results: RepoApplyResult[] }>
  recordChoice(body: unknown): void
  /** Starts the relay device flow and answers its user code; the login finishes in the background, and the next `state` detects the saved session. */
  signIn(): Promise<{ verificationUri: string; userCode: string }>
  applyFirstView(): Promise<{ view: 'needs-me'; url: string }>
}

export function createSetupService(deps: SetupDeps): SetupService {
  const ctx = (): OnboardContext => ({ ...deps.ctx, readPref: (key) => deps.prefs?.all()[key] })
  const signIn: { pending: boolean; error: string | null } = { pending: false, error: null }
  return {
    async state() {
      const steps = await detectAll(ctx())
      const tiers = (() => {
        try {
          return Object.fromEntries(repoEvents(ctx()).map((e) => [e.repo, e.tier]))
        } catch {
          return {}
        }
      })()
      return { steps, resumeAt: resumeAt(steps), tiers, signIn: { ...signIn } }
    },

    async applyRepos(body) {
      const parsed = ReposBody.safeParse(body)
      if (!parsed.success) throw new SetupError(400, 'body needs a non-empty repos array')
      try {
        return await applyRepos(ctx(), parsed.data.repos)
      } catch (error) {
        if (error instanceof SetupRequestError) throw new SetupError(400, error.message)
        throw new SetupError(502, errorMessage(error))
      }
    },

    async applyRepoSetup(body) {
      const parsed = SetupBody.safeParse(body)
      if (!parsed.success) throw new SetupError(400, 'body needs a rows array of { repo, label, epic? }')
      try {
        const rows = parsed.data.rows.map(({ repo, label, epic }) => ({ repo, label, ...(epic === undefined ? {} : { epic }) }))
        return { results: await applyRepoSetup(ctx(), rows) }
      } catch (error) {
        if (error instanceof SetupRequestError) throw new SetupError(400, error.message)
        throw error
      }
    },

    recordChoice(body) {
      const parsed = ChoicesBody.safeParse(body)
      if (!parsed.success) throw new SetupError(400, 'body needs declinedApp or untracked, a repo name')
      recordChoice(deps.ctx.onboardingPath, parsed.data)
    },

    signIn() {
      const { relay } = deps.ctx
      if (relay === undefined) return Promise.reject(new SetupError(409, 'no relay is configured'))
      if (signIn.pending) return Promise.reject(new SetupError(409, 'a sign-in is already waiting for its code to be entered'))
      signIn.pending = true
      signIn.error = null
      const login = deps.relayLogin ?? defaultRelayLogin
      return new Promise((resolve, reject) => {
        const clearPending = (): void => {
          signIn.pending = false
        }
        login({
          relayUrl: relay.url,
          clientId: relay.clientId,
          sessionPath: relay.sessionPath,
          fetch: deps.ctx.fetch,
          log: (line) => {
            const match = /Open (\S+) and enter the code (\S+)/.exec(line)
            if (match?.[1] !== undefined && match[2] !== undefined) resolve({ verificationUri: match[1], userCode: match[2] })
          },
        })
          .catch((error: unknown) => {
            signIn.error = errorMessage(error)
            reject(new SetupError(502, signIn.error))
          })
          .then(clearPending, clearPending)
      })
    },

    async applyFirstView() {
      // A store whose write is async is awaited, so the next `state` reads the saved view.
      const writes: Array<void | Promise<void>> = []
      const result = applyFirstView((key, value) => {
        writes.push(deps.prefs?.set(key, value))
      })
      await Promise.all(writes)
      return result
    },
  }
}
