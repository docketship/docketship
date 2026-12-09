// #3313: a stable id for one subscription account on one install. The agent computes it from the account email and the install's salt, so the email never leaves the agent.
import { createHmac } from 'node:crypto'

const KEY_HEX_LENGTH = 16

/** The first 16 hex characters of `HMAC-SHA256(salt, lower-cased email)`. The same email under the same salt gives the same key on every run; a different salt gives a different key. */
export function accountKeyOf(email: string, salt: string): string {
  return createHmac('sha256', salt).update(email.trim().toLowerCase()).digest('hex').slice(0, KEY_HEX_LENGTH)
}

/**
 * docketship#3448: the key of a T3-signed-in account: `HMAC-SHA256(salt, lower-cased email + "|" + workspaceId)`, first 16 hex characters. Two T3 provider instances (on one machine or
 * two) that carry the same email and workspace id give the same key; the same email in another workspace gives another. The email never leaves the agent.
 */
export function identityKeyOf(email: string, workspaceId: string, salt: string): string {
  return createHmac('sha256', salt).update(`${email.trim().toLowerCase()}|${workspaceId.trim()}`).digest('hex').slice(0, KEY_HEX_LENGTH)
}

/** docketship#3448: the key of an OpenRouter key: `HMAC-SHA256(salt, "openrouter|" + the key's identity)`, first 16 hex characters. Two machines that read one key get one account. */
export function openRouterKeyOf(keyIdentity: string, salt: string): string {
  return createHmac('sha256', salt).update(`openrouter|${keyIdentity}`).digest('hex').slice(0, KEY_HEX_LENGTH)
}

/** The key of an Antigravity quota pool: `HMAC-SHA256(salt, "antigravity|" + lower-cased groupId)`, first 16 hex characters. Two machines that read the same pool get one account. */
export function antigravityKeyOf(groupId: string, salt: string): string {
  return createHmac('sha256', salt).update(`antigravity|${groupId.trim().toLowerCase()}`).digest('hex').slice(0, KEY_HEX_LENGTH)
}
