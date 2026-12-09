import { PACKAGE_DEFAULTS, POLICY_KEYS, type PolicyKey, type PolicyValues } from './keys.js'
import { mergeApprovals, type ApprovalGateValues } from './approvals.js'
import { capKey, type Capped } from './ceiling.js'
import type { DefaultConfig } from './default-config.js'

/** Where a resolved value came from. `repo-override` is the repo's `projects.json` entry; `repo-file` is its committed override file (CONFIG-2, #37). */
type PolicyLayer = 'package' | 'default-config' | 'repo-override' | 'repo-file' | 'unset'
interface ResolvedKey {
  value: unknown
  layer: PolicyLayer
  /** docketship#4088: set when the workspace ceiling changed `value`; `value` is the capped one and `from` what the layers resolved. */
  capped?: Capped
}
export type ResolvedPolicy = Record<PolicyKey, ResolvedKey>

type MergeHold = NonNullable<PolicyValues['merge_hold']>

function holdOf(value: unknown): MergeHold {
  const hold = (value ?? {}) as Partial<MergeHold>
  return { hold: hold.hold ?? [], hold_paths: hold.hold_paths ?? [], labels: hold.labels ?? [] }
}

/**
 * CONFIG-2 (#37): the repo override file's value for `key` laid over what the lower layers resolved. A merge floor
 * cannot be loosened, so `merge_hold` adds the file's patterns to the lower layers' patterns and `approvals` adds the file's gates of new ids; every other key is replaced.
 */
function layerRepoFile(key: PolicyKey, below: unknown, file: unknown): unknown {
  // reqts/approvals-policy.md: a gate a lower layer holds keeps its definition; the file adds gates with new ids.
  if (key === 'approvals') return mergeApprovals(below as ApprovalGateValues[] | undefined, file as ApprovalGateValues[]);
  if (key !== 'merge_hold') return file;
  const lower = holdOf(below);
  const upper = holdOf(file);
  return { hold: [...new Set([...lower.hold, ...upper.hold])], hold_paths: [...new Set([...lower.hold_paths, ...upper.hold_paths])], labels: [...new Set([...lower.labels, ...upper.labels])] };
}

/** `project` with the repo override file's keys laid over it (`layerRepoFile`). `null`: the repo has no usable file. */
export function withRepoFile<T extends object>(project: T, file: PolicyValues | null): T {
  if (file === null) return project;
  const merged: Record<string, unknown> = { ...(project as Record<string, unknown>) };
  for (const key of POLICY_KEYS) {
    if (file[key] !== undefined) merged[key] = layerRepoFile(key, merged[key], file[key]);
  }
  return merged as T;
}

/** Each key takes the last layer that sets it: package defaults, default config, the repo's `projects.json` entry, then its committed override file. docketship#4088: then the default config's ceiling caps `auto_merge`, `risk` and `scope_risk.story`. */
export function resolvePolicy(defaults: DefaultConfig, override: Partial<Record<PolicyKey, unknown>> = {}, file: PolicyValues | null = null): ResolvedPolicy {
  const resolved = {} as ResolvedPolicy
  for (const key of POLICY_KEYS) {
    const layers: [PolicyLayer, unknown][] = [
      ['package', PACKAGE_DEFAULTS[key]],
      ['default-config', defaults.policy[key]],
      ['repo-override', override[key]],
    ]
    resolved[key] = { value: undefined, layer: 'unset' }
    for (const [layer, value] of layers) if (value !== undefined) resolved[key] = { value, layer }
    const fileValue = file?.[key]
    if (fileValue !== undefined) resolved[key] = { value: layerRepoFile(key, resolved[key].value, fileValue), layer: 'repo-file' }
    const capped = capKey(key, resolved[key].value, defaults.ceiling)
    if (capped?.capped !== undefined) resolved[key] = { ...resolved[key], value: capped.value, capped: capped.capped }
  }
  return resolved
}

export type { PolicyValues }
