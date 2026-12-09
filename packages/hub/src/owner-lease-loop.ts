// docketship#2867: the hub's automation owner lease loop, split out of `serve-live.ts` so a test drives the same ticks the live hub runs. `serveLive` starts it right after the listener opens, so a hub whose state store did not answer at its start claims each class on a later tick.
import { HUB_OWNER_TICK_MS, type AutomationClass, type HubOwnerLeases } from '../../core/src/automation-owner.js'

export interface OwnerLeaseLoop {
  /** Stops the interval. The caller releases the leases. */
  stop(): void
}

export interface OwnerLeaseLoopDeps {
  owner: Pick<HubOwnerLeases, 'tick' | 'held' | 'refused'>
  /** The classes the hub was asked to own. With every class refused, the loop does not start. */
  classes: readonly AutomationClass[]
  log: (message: string) => void
  warn: (message: string) => void
  /** Arms `run` every `ms`; returns the function that stops it. Default: `setInterval`. */
  every?: (run: () => void, ms: number) => () => void
}

const realEvery = (run: () => void, ms: number): (() => void) => {
  const timer = setInterval(run, ms)
  return () => clearInterval(timer)
}

/** docketship#2254: the hub owns each listed class while it renews the lease; a class it fails to renew goes back to the bridges. The first tick runs before this returns; a tick that finds the store unreachable logs and leaves the class for the next tick. */
export async function startOwnerLeaseLoop({ owner, classes, log, warn, every = realEvery }: OwnerLeaseLoopDeps): Promise<OwnerLeaseLoop> {
  let ticking = false
  const ownerTick = async (): Promise<void> => {
    if (ticking) return
    ticking = true
    try {
      const { lost } = await owner.tick()
      if (lost.length > 0) log(`automation owner lease lost, handed back to the bridges: ${lost.join(', ')}`)
    } catch (error) {
      warn(`automation owner lease tick failed: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      ticking = false
    }
  }
  if (owner.refused().length >= classes.length) return { stop: () => undefined }
  await ownerTick()
  log(`automation owner leases held: ${owner.held().join(', ') || 'none'}`)
  return { stop: every(() => void ownerTick(), HUB_OWNER_TICK_MS) }
}
