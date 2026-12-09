// reqts/raptor-review.md, `candidate-finder`: per-file line counts from `git diff --numstat --no-renames`, so a path never holds `=>`.

export interface FileStat {
  path: string
  added: number
  deleted: number
}

/** A binary file prints `-` for both counts; it counts as 0 and 0. */
export function parseNumstat(text: string): FileStat[] {
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const [added = '', deleted = '', ...path] = line.split('\t')
      return { path: path.join('\t'), added: Number(added) || 0, deleted: Number(deleted) || 0 }
    })
}

export function totals(stats: readonly FileStat[]): { files: number; added: number; deleted: number } {
  return {
    files: stats.length,
    added: stats.reduce((sum, stat) => sum + stat.added, 0),
    deleted: stats.reduce((sum, stat) => sum + stat.deleted, 0),
  }
}
