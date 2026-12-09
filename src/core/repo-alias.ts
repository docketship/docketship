// docketship#3339: after a repo rename, a thread launched under the old slug keeps its id for good: `dk.<base64url(subject key)>.<uuid>` lives in T3's own store on every machine.
// A configured alias (`repoAliases` in config.json, written by `docketship repo-rename`) makes both thread-id decoders return the new slug, so that thread binds to its story's row.
// The list is set once at process start, before the first decode: the decoders memoise their answers.
import { z } from 'zod'
import { renameText, type SlugPair } from './repo-rename.js'

export const RepoAliasesSchema = z.array(z.object({ from: z.string().min(1), to: z.string().min(1) }))

let aliases: readonly SlugPair[] = []

/** Installs the aliases every later `aliasSubject` applies; `[]` clears them. */
export function setRepoAliases(next: readonly SlugPair[]): void {
  aliases = next
}

/** The aliases from a config value: the list when it parses, else none (a config another reader rejects must not stop a hook or a decode). */
export function parseRepoAliases(raw: unknown): SlugPair[] {
  const parsed = RepoAliasesSchema.safeParse(raw)
  return parsed.success ? parsed.data : []
}

/** `subject` with each aliased old slug replaced by its new one. */
export function aliasSubject(subject: string): string {
  return aliases.reduce((text, alias) => renameText(text, alias), subject)
}
