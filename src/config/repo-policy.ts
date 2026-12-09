import type { RepoPolicyLine } from '../templates/context-bundle.js'
import type { PolicySource } from '../../packages/hub/src/github-read/policy-source.js'

/**
 * BRIEF-6 (#535): the policy line a launched thread's brief carries, read from the same snapshot the row lifecycle uses
 * (registry entry, default config, the repo's committed override file). `merge` is the merge column of
 * claude-conductor's `resolve_entry`: risk `low` with `auto_merge`, else false. `undefined`: the registry lists no such repo.
 */
export function createRepoPolicy(source: PolicySource): (repo: string, labels?: readonly string[]) => RepoPolicyLine | undefined {
  return (repo, labels = []) => {
    const policy = source.snapshot().repos[repo.toLowerCase()]
    if (policy === undefined) return undefined
    // docketship#730: a story labeled into `merge_hold.labels` does not merge on its own.
    const held = policy.mergeHold.labels.filter((label) => labels.includes(label))
    return { merge: policy.risk === 'low' && policy.autoMerge && held.length === 0, risk: policy.risk, decide: 'guess', ...(held.length === 0 ? {} : { held }), ...(policy.sandbox === 'container' ? { sandbox: 'container' as const } : {}) }
  }
}
