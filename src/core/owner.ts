// docketship#3293: the person this install works for. Briefs, hooks and page strings name the owner from config, never a fixed first name.
import { z } from 'zod'

export const OwnerSchema = z.object({ login: z.string().min(1), name: z.string().min(1) })
export interface Owner {
  login: string
  name: string
}

/** The owner a process names before config or `gh api user` has said who it is. */
const DEFAULT_OWNER: Owner = { login: 'owner', name: 'the owner' }

let current: Owner = DEFAULT_OWNER

export const currentOwner = (): Owner => current
export const ownerName = (): string => current.name

/** Installs the owner every later brief, hook message and page string names. Returns the owner it replaced. */
export function setOwner(next: Owner): Owner {
  const previous = current
  current = next
  return previous
}

/** The owner a `gh api user` body names: `name` when the account has one, else the login. `null` when the body has no login. */
export function ownerFromGhUser(body: unknown): Owner | null {
  const parsed = z.object({ login: z.string().min(1), name: z.string().nullish() }).safeParse(body)
  if (!parsed.success) return null
  const name = parsed.data.name?.trim()
  return { login: parsed.data.login, name: name === undefined || name === '' ? parsed.data.login : name }
}


/**
 * The owner a config names, else the one `gh api user` names (`read` returns that call's JSON body). A config that names an owner never calls `read`.
 * `null` when neither answers; the caller keeps the default owner.
 */
export async function resolveOwner(configured: Owner | undefined, read: () => Promise<unknown>): Promise<Owner | null> {
  if (configured !== undefined) return configured
  try {
    return ownerFromGhUser(await read())
  } catch {
    return null
  }
}
