// #4723, #4725: the owner denylist's one reading and one digest, shared by `scripts/leak-scan.ts`, `scripts/leak-denylist-compare.ts` and
// `docketship audit-daily`. `scripts/` runs this file with `node --experimental-strip-types`, so it imports node: builtins only.
import { createHash } from 'node:crypto'

/** Where each Mac keeps its list, relative to the home directory. */
export const DENYLIST_HOME_PATH = '.config/docketship/leak-denylist.txt'

/** The `ssh` arguments that read the other Mac's list. BatchMode makes a host that asks for a password fail instead of waiting. */
export function peerDenylistSshArgs(host: string): string[] {
  return ['-o', 'BatchMode=yes', host, 'cat', `~/${DENYLIST_HOME_PATH}`]
}

export function parseDenylist(text: string): Array<{ line: number; needle: string }> {
  const out: Array<{ line: number; needle: string }> = []
  text.split('\n').forEach((raw, i) => {
    const needle = raw.trim().toLowerCase()
    if (needle !== '' && !needle.startsWith('#')) out.push({ line: i + 1, needle })
  })
  return out
}

/** The list's distinct terms, sorted. */
export function denylistTerms(text: string): string[] {
  return [...new Set(parseDenylist(text).map((t) => t.needle))].sort()
}

export interface ListDigest {
  sha256: string
  terms: number
}

/** The sha256 of the list's distinct terms, sorted and joined by newlines, and the count of those terms. */
export function digestDenylist(text: string): ListDigest {
  const terms = denylistTerms(text)
  return { sha256: createHash('sha256').update(terms.join('\n')).digest('hex'), terms: terms.length }
}

/**
 * True when `email` contains a denylist term. A GitHub noreply address (`<id>+<login>@users.noreply.github.com`) is exempt: the guard
 * tells contributors to commit as that address, and it embeds their login, which the denylist may name.
 */
export function emailHitsDenylist(email: string, terms: readonly string[]): boolean {
  const lower = email.trim().toLowerCase()
  if (lower.endsWith('@users.noreply.github.com')) return false
  return terms.some((term) => term !== '' && lower.includes(term.toLowerCase()))
}
