// docketship#4242: which editor wrote each line of a story body. GitHub's `userContentEdits` lists the body as each edit left it, so a line belongs to the editor
// of the first edit whose body held it. A later write that leaves the line alone does not take it over. Pure: no I/O.

export interface BodyVersion {
  /** The body as this edit left it. */
  body: string
  /** An id for the editor of this edit; the caller maps it back to an actor. */
  editor: string
}

/** The text two lines share when they differ only in a checkbox tick or trailing space: a box flip is not a rewrite. */
const lineKey = (line: string): string => line.replace(/^(\s*[-*]\s+)\[[xX]\]/, '$1[ ]').trimEnd()

const keysOf = (body: string): string[] => body.split(/\r\n|\r|\n/).map(lineKey).filter((key) => key !== '')

/**
 * The editors of each line of the newest version. `versions` run oldest first. A line that appears more often than in the version before adds one entry for each new
 * copy, attributed to that version's editor; a line that appears less often drops its newest copies. A line the newest version lacks is absent from the result.
 */
export function lineEditors(versions: readonly BodyVersion[]): (line: string) => readonly string[] {
  const held = new Map<string, string[]>()
  for (const version of versions) {
    const counts = new Map<string, number>()
    for (const key of keysOf(version.body)) counts.set(key, (counts.get(key) ?? 0) + 1)
    for (const key of [...held.keys()]) if (!counts.has(key)) held.delete(key)
    for (const [key, count] of counts) {
      const editors = held.get(key) ?? []
      if (count > editors.length) while (editors.length < count) editors.push(version.editor)
      else editors.length = count
      held.set(key, editors)
    }
  }
  return (line) => [...new Set(held.get(lineKey(line)) ?? [])]
}

/**
 * docketship#4376: the editors of the edits that removed a line `linesOf` picks out of the version before. `versions` run oldest first. A line counts as removed when the
 * edit's body holds fewer copies of it than the body before; a checkbox flip is not a removal.
 */
export function removalEditors(versions: readonly BodyVersion[], linesOf: (body: string) => readonly string[]): string[] {
  const removers = new Set<string>()
  for (let i = 1; i < versions.length; i++) {
    const before = versions[i - 1]
    const after = versions[i]
    if (before === undefined || after === undefined) continue
    const counts = new Map<string, number>()
    for (const line of linesOf(after.body)) counts.set(lineKey(line), (counts.get(lineKey(line)) ?? 0) + 1)
    for (const line of linesOf(before.body)) {
      const key = lineKey(line)
      const left = counts.get(key) ?? 0
      if (left === 0) removers.add(after.editor)
      else counts.set(key, left - 1)
    }
  }
  return [...removers]
}
