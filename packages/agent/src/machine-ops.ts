// docketship#2361: the agent's `machine` command. The bridge's setup, theme and settings routes read and write this machine (T3's theme over DevTools, the Mac's appearance, Tailscale, the registry and onboarding
// files, the theme report); the hub asks the agent on that machine instead. Each op runs the bridge's own reader or service, handed in here, so the bridge route and this command answer one shape.
import type { MachineOp } from '@docketship/contracts'
import type { HostAppearance } from '../../../src/host/host-appearance.js'
import { SetupError, type SetupService } from '../../../src/onboard/service.js'
import type { TailnetAccess } from '../../../src/host/tailnet-access.js'
import type { ThemeSetup } from '../../../src/host/theme-setup.js'
import { errorMessage } from '../../../src/util/errors.js'
import { CommandError } from './commands.js'

export interface MachineOpsDeps {
  /** T3's selected theme id over its DevTools port (`readT3Theme`); null when it cannot be read. */
  readT3Theme(): Promise<string | null>
  /** The Mac's light or dark setting (`readHostAppearance`); null when it cannot be read. */
  hostAppearance(): Promise<HostAppearance | null>
  /** The addresses another tailnet device opens the picker at (`readTailnetAccess`). */
  tailnetAccess(): Promise<TailnetAccess>
  /** The theme setup thread and its saved report (`createThemeSetup`). */
  themeSetup: Pick<ThemeSetup, 'start' | 'report' | 'css' | 'reportedAt'>
  /** The `/api/setup` logic (`createSetupService`). */
  setup: SetupService
  /** docketship#3321: a reading taken now: whether T3 answers, the 1-minute load average and the free memory in MB (null when the host reads neither). */
  probe(): Promise<ProbeReading>
}

/** What the `probe` op answers. */
interface ProbeReading {
  t3: 'ok' | 'error'
  load: number | null
  freeMemMb: number | null
}

export interface MachineOps {
  /** Runs one op and answers its body. Throws a `CommandError` on failure. */
  run(op: MachineOp, body: unknown): Promise<Record<string, unknown>>
}

const codeOf = (error: SetupError): 'invalid' | 'conflict' | 'internal' => (error.status === 400 ? 'invalid' : error.status === 409 ? 'conflict' : 'internal')

/** Runs `work`; a refused setup request becomes the command error of the same meaning, and any other failure is `internal`. */
async function guarded<T>(work: () => Promise<T> | T): Promise<T> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof CommandError) throw error
    if (error instanceof SetupError) throw new CommandError(codeOf(error), error.message)
    throw new CommandError('internal', errorMessage(error))
  }
}

export function createMachineOps(deps: MachineOpsDeps): MachineOps {
  return {
    run: (op, body) =>
      guarded(async (): Promise<Record<string, unknown>> => {
        switch (op) {
          case 't3-theme':
            return { theme: (await deps.readT3Theme().catch(() => null)) ?? null }
          case 'host-appearance':
            return { appearance: (await deps.hostAppearance().catch(() => null)) ?? null }
          case 'tailnet-access':
            return { ...(await deps.tailnetAccess()) }
          case 'theme-reported-at':
            return { reportedAt: deps.themeSetup.reportedAt() }
          case 'theme-css':
            return { css: deps.themeSetup.css() }
          case 'theme-sync':
            return { ...(await deps.themeSetup.start()) }
          case 'theme-report': {
            const result = await deps.themeSetup.report(body)
            return result.ok ? { ok: true } : { ok: false, status: result.status, error: result.error }
          }
          case 'probe':
            return { ...(await deps.probe()) }
          case 'setup':
            return { ...(await deps.setup.state()) }
          case 'setup-repos':
            return { ...(await deps.setup.applyRepos(body)) }
          case 'setup-repo-setup':
            return { ...(await deps.setup.applyRepoSetup(body)) }
          case 'setup-choices':
            deps.setup.recordChoice(body)
            return {}
          case 'setup-sign-in':
            return { ...(await deps.setup.signIn()) }
          case 'setup-first-view':
            return { ...(await deps.setup.applyFirstView()) }
        }
      }),
  }
}
