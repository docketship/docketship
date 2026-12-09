// The feature-map guard's checks (docketship#948). They run only in tests/unit/feature-map-guard.test.ts; the parsers they read with stay in src/verify/feature-map.ts, which verify-daily calls.
import { ACTION_SPEC } from '../../src/core/action-spec.js'
import type { Covers } from '../../src/verify/feature-map.js'

export interface FeatureMapVerdict {
  ok: boolean
  /** Actions and subcommands no feature file covers and no allowlist entry names. */
  unmappedActions: string[]
  unmappedSubcommands: string[]
  /** Allowlist entries that name nothing real; they must come out, so the allowlist only shrinks. */
  staleAllowlist: string[]
}

/** Every row action: the keys of `ACTION_SPEC`. */
export function actionOps(): string[] {
  return Object.keys(ACTION_SPEC)
}

/** Reads verify/features/unmapped.json; a missing file reads as an empty allowlist. */
export function readAllowlist(json: string): Covers {
  const parsed = JSON.parse(json) as Partial<Covers>
  return { actions: parsed.actions ?? [], subcommands: parsed.subcommands ?? [] }
}

export function checkFeatureMap(input: {
  actions: readonly string[]
  subcommands: readonly string[]
  covers: Covers
  allowlist: Covers
}): FeatureMapVerdict {
  const coveredActions = new Set(input.covers.actions)
  const coveredSubcommands = new Set(input.covers.subcommands)
  const unmappedActions = input.actions.filter((op) => !coveredActions.has(op) && !input.allowlist.actions.includes(op))
  const unmappedSubcommands = input.subcommands.filter((command) => !coveredSubcommands.has(command) && !input.allowlist.subcommands.includes(command))
  const staleAllowlist = [
    ...input.allowlist.actions.filter((op) => !input.actions.includes(op)).map((op) => `action ${op}`),
    ...input.allowlist.subcommands.filter((command) => !input.subcommands.includes(command)).map((command) => `subcommand ${command}`),
  ]
  return { ok: unmappedActions.length === 0 && unmappedSubcommands.length === 0 && staleAllowlist.length === 0, unmappedActions, unmappedSubcommands, staleAllowlist }
}
