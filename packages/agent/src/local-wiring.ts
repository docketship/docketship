// docketship#5577: the journey wiring both agent harnesses share. `t3-live.ts` (the T3 agent) and `claude-live.ts` (the `--harness claude-code` agent) take their `journey-run` host from here,
// so a `journey-run` command finds the same checkout whichever harness the agent runs. The registry checkouts come from `registry-checkout.ts`.
import { normalizeProject } from '../../../src/config/project-path.js'
import { ownRepo } from '../../../src/core/own-repo.js'
import { createJourneyGate, createJourneyHost, DEFAULT_MAX_JOURNEY_RUNS, realJourneyHostIo } from '../../../src/verify/journey-run.js'
import { CommandError, type T3CommandsOptions } from './commands.js'

/**
 * docketship#4012: `journey-run` builds scratch worktrees of this machine's docketship checkout, found in the registry on the first run. The host and its one-build-per-sha cache live as long as the agent;
 * `close` removes what the host holds.
 */
export function createLocalJourneys(checkoutFor: (repo: string) => string | undefined): { journeys: NonNullable<T3CommandsOptions['journeys']>; close: () => Promise<void> } {
  const journeyGate = createJourneyGate(DEFAULT_MAX_JOURNEY_RUNS)
  let journeyHost: ReturnType<typeof createJourneyHost> | undefined
  return {
    journeys: {
      run: (request) =>
        journeyGate(async () => {
          if (journeyHost === undefined) {
            const repo = ownRepo()
            const dir = checkoutFor(repo)
            if (dir === undefined) throw new CommandError('invalid', `this machine has no checkout of ${repo} in its registry`)
            journeyHost = createJourneyHost(realJourneyHostIo(normalizeProject(dir)))
          }
          return journeyHost.run(request)
        }),
    },
    close: async () => void (await journeyHost?.close()),
  }
}
