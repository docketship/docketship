// docketship#133: the hub's own readiness run. It builds the context the hub has: this machine's probes against its config, the state store's probe, and the fact that the hub is serving.
import type { Config } from '../../../src/config/config.js'
import { runReadiness, type ReadinessReport } from '../../../src/readiness/checks.js'
import { liveMachineProbes, withConfig } from '../../../src/readiness/live.js'
import type { LiveComponent, LiveProbes } from '../../../src/readiness/probes.js'
import type { StoreHealth } from '../../../src/state/store-health.js'

export interface HubReadinessInput {
  config: Config
  /** The probe of the hub's state store (`storeProbeOf`); null where the store has none. */
  storeProbe: (() => Promise<StoreHealth>) | null
  platform: NodeJS.Platform
  now: () => Date
}

/** The run `serve.ts` hands the readiness service: machine checks, the store and the hub, with what a hub-only or Linux hub does not need read as `skip`. */
/** `extra` holds the probes only the running hub can read (docketship#138: the rows and ledger behind `stalledMerges`). */
export function hubReadiness(input: HubReadinessInput): (extra?: Pick<LiveProbes, 'stalledMerges'>) => Promise<ReadinessReport> {
  const { config, storeProbe } = input
  const hubOnly = config.hubOnly === true
  return (extra = {}) =>
    runReadiness(
      {
        machine: withConfig(liveMachineProbes(), config),
        live: {
          hub: async (): Promise<LiveComponent> => ({ status: 'up', reason: 'this hub is serving' }),
          ...extra,
          ...(storeProbe === null
            ? {}
            : {
                store: async (): Promise<LiveComponent> => {
                  const health = await storeProbe()
                  return { status: health.status, reason: health.reason, data: health }
                },
              }),
        },
        expect: { t3: !hubOnly, claude: !hubOnly, tailscale: input.platform !== 'linux', githubApp: false, stateStore: true },
      },
      input.now,
    )
}
