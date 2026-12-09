import { z } from 'zod'
import { actionSpec } from '../core/action-spec.js'
import type { ActionOp } from '../core/model.js'
import type { GitHubPort } from '../ports/index.js'
import { EMPTY_DEFAULT_CONFIG, loadDefaultConfig, type Member } from './default-config.js'

/** TEAM-1 (#42): a listed member's role, or `guest` for a login the default config does not list. */
type ViewerRole = Member['role'] | 'guest'

export interface ViewerAccess {
  /** The signed-in `gh` login; `null` when `gh auth status` reports none. */
  login: string | null
  role: ViewerRole
  /** A guest's buttons are read-only; TEAM-4 (#45) checks the role in `createRoleGate`. */
  readOnly: boolean
  /** TEAM-666 (#666): set when the member list has entries and none is this viewer (or `gh` has no login); absent otherwise. */
  notListed?: true
}

const AuthStatusSchema = z.object({ hosts: z.record(z.string(), z.array(z.object({ active: z.boolean(), login: z.string() }))) })

/** The active account's login on github.com, from `gh auth status --json hosts`; `null` when gh is not signed in. */
async function readViewerLogin(gh: Pick<GitHubPort, 'run'>): Promise<string | null> {
  try {
    const parsed = AuthStatusSchema.parse(JSON.parse((await gh.run(['auth', 'status', '--json', 'hosts'])).stdout))
    return parsed.hosts['github.com']?.find((account) => account.active)?.login ?? null
  } catch {
    return null
  }
}

/**
 * GitHub logins compare without regard to case. A workspace with no members list has one person in it, so the viewer is its
 * maintainer (TEAM-666, #666); with members listed, a login not among them is a guest.
 */
function resolveViewer(members: readonly Member[], login: string | null): ViewerAccess {
  if (members.length === 0) return { login, role: 'maintainer', readOnly: false }
  const member = login === null ? undefined : members.find((m) => m.login.toLowerCase() === login.toLowerCase())
  return member === undefined ? { login, role: 'guest', readOnly: true, notListed: true } : { login, role: member.role, readOnly: false }
}

/** Reads the default config and the `gh` login on each call, so an edited member list or a re-run `gh auth login` takes effect at once. */
export function createViewerReader(deps: { defaultConfigPath: string | undefined; gh: Pick<GitHubPort, 'run'> }): () => Promise<ViewerAccess> {
  return async () => {
    const defaults = deps.defaultConfigPath === undefined ? EMPTY_DEFAULT_CONFIG : loadDefaultConfig(deps.defaultConfigPath)
    return resolveViewer(defaults.members, await readViewerLogin(deps.gh))
  }
}

const RANK: Record<ViewerRole, number> = { guest: 0, member: 1, maintainer: 2 }

/** The reason `viewer` may not run `op`, or `null` when `op` is open to the viewer's role. */
function roleRefusal(viewer: Pick<ViewerAccess, 'login' | 'role'>, op: ActionOp): string | null {
  // TEAM-4 (#45): `role` is the lowest role a gated op accepts; every other op is open to every viewer.
  const gate = actionSpec(op).role
  if (gate === undefined || RANK[viewer.role] >= RANK[gate.min]) return null
  const { min: needed, label } = gate
  const who = viewer.login ?? 'The signed-out viewer'
  return `${label} needs the ${needed} role${needed === 'member' ? ' or above' : ''}; ${who} is ${viewer.role === 'guest' ? 'a guest' : `a ${viewer.role}`}.`
}

export interface RoleGate {
  /** Reads the viewer again when the last read is older than `ttlMs`, so `cachedRefusal` follows an edited member list or a re-run `gh auth login`. */
  refresh(): Promise<void>
  /** The reason the viewer may not run `op`, from a fresh read; `null` when allowed. */
  refusal(op: ActionOp): Promise<string | null>
  /** The reason from the last read, for the synchronous row overlay; `null` before any read. */
  cachedRefusal(op: ActionOp): string | null
}

const GATE_TTL_MS = 5_000

/**
 * A workspace whose default config lists no members applies no role check (a single-person workspace has no one to
 * lock out). With members listed, a login not among them is a guest.
 */
export function createRoleGate(deps: { defaultConfigPath: string | undefined; gh: Pick<GitHubPort, 'run'>; ttlMs?: number; now?: () => number }): RoleGate {
  const ttlMs = deps.ttlMs ?? GATE_TTL_MS
  const now = deps.now ?? Date.now
  let viewer: Pick<ViewerAccess, 'login' | 'role'> | null = null
  let readAt = Number.NEGATIVE_INFINITY
  let reading: Promise<void> | null = null
  const read = async (): Promise<void> => {
    const defaults = deps.defaultConfigPath === undefined ? EMPTY_DEFAULT_CONFIG : loadDefaultConfig(deps.defaultConfigPath)
    const login = await readViewerLogin(deps.gh)
    viewer = defaults.members.length === 0 ? null : resolveViewer(defaults.members, login)
    readAt = now()
  }
  const refresh = async (): Promise<void> => {
    if (now() - readAt < ttlMs) return
    reading ??= read().finally(() => {
      reading = null
    })
    await reading
  }
  const cachedRefusal = (op: ActionOp): string | null => (viewer === null ? null : roleRefusal(viewer, op))
  return {
    refresh,
    refusal: async (op) => {
      await refresh()
      return cachedRefusal(op)
    },
    cachedRefusal,
  }
}
