// docketship#2610 (reqts/self-healing.md): invariant `claim-stuck`. A merge claim on PR #2507 outlived a state store outage (its release failed and its ttl was 24 h), and the merge lane stalled nine PRs.
// The event is a claim call that finds its effect held by a claim this hub owns, with no confirm, older than the in-flight ttl (`EffectClaims` calls `onHeld`). The repair frees that claim through the
// heal runner, so it happens once per subject per 24 h, writes a `heal:claim-stuck` record keyed on the claim's store key, and files a story when it repeats. The caller that met the held claim
// then takes it, so the merge lane merges the PR in the same pass. This module owns no timer.
import { HEAL_INVARIANTS } from '../../../src/core/heal.ts'
import type { ClaimInspection } from '../../../src/state/effect-claims.ts'
import type { HubHeal } from './heal.ts'

/** The `onHeld` of the hub's effect claims: true when the stuck claim was released, false when the 24 h cap or a failed release left it held. */
export function claimStuckHook(heal: Pick<HubHeal, 'run'>): (claim: ClaimInspection) => Promise<boolean> {
  return async (claim) => {
    const outcome = await heal.run(
      { subject: claim.effect.subject, invariant: 'claim-stuck', cause: claim.key, reversal: HEAL_INVARIANTS['claim-stuck']?.reversal ?? '' },
      () => claim.release(),
    )
    return outcome === 'repaired'
  }
}

/** True for a holder id this hub writes: the github and budget runners claim as `hub-<host>`, the row writes as `hub:<host>`. */
export const isThisHub = (holder: string, host: string): boolean => holder === `hub-${host}` || holder === `hub:${host}`
