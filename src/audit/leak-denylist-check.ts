// #4725: the daily audit compares this Mac's owner leak denylist with the other Mac's, so a one-sided edit shows in the digest. It only
// reports: it writes neither list, and no line it returns holds a term.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DENYLIST_HOME_PATH, denylistTerms, digestDenylist, peerDenylistSshArgs } from '../core/leak-denylist.js'
import { ports } from '../ports/index.js'
import { RunError } from '../ports/types.js'

/** A sleeping or unreachable Mac leaves `ssh` waiting on the TCP connect. */
const SSH_TIMEOUT_MS = 30_000

/** The host as the digest may print it: a name that holds a term of a list that was read is withheld. */
function printable(host: string, ...lists: string[]): string {
  const name = host.toLowerCase()
  return lists.some((text) => denylistTerms(text).some((term) => name.includes(term))) ? '(peer host name withheld: it holds a denylist term)' : host
}

/** How a failed `ssh` ended. Its output is never read: it could echo a line of the peer's list. */
function failureOf(error: unknown): string {
  if (!(error instanceof RunError)) return 'did not run'
  if (error.killed) return 'timed out'
  return error.code === undefined ? `ended on signal ${error.signal ?? 'unknown'}` : `exited ${error.code}`
}

/** One line for the digest: `match`, `split` with both sha256 values, or `not compared` with the reason. */
export async function compareLeakDenylists(host: string): Promise<string> {
  let local: string
  try {
    local = readFileSync(join(ports().env.home(), DENYLIST_HOME_PATH), 'utf8')
  } catch {
    return `not compared: this Mac's ~/${DENYLIST_HOME_PATH} cannot be read`
  }
  let peer: string
  try {
    peer = (await ports().env.run('ssh', peerDenylistSshArgs(host), { timeoutMs: SSH_TIMEOUT_MS })).stdout
  } catch (error) {
    return `not compared: ssh to ${printable(host, local)} ${failureOf(error)}`
  }
  const [mine, theirs] = [digestDenylist(local).sha256, digestDenylist(peer).sha256]
  const name = printable(host, local, peer)
  return mine === theirs ? `match: this Mac and ${name} sha256 ${mine}` : `split: this Mac sha256 ${mine}, ${name} sha256 ${theirs}`
}
