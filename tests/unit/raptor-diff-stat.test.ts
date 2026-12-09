import { describe, expect, it } from 'vitest'
import { parseNumstat, totals } from '../../src/raptor/diff-stat.js'

// reqts/raptor-review.md, `candidate-finder`: lines added and deleted per file, read from `git diff --numstat --no-renames`.

describe('parseNumstat', () => {
  it('reads added and deleted lines per path', () => {
    expect(parseNumstat('3\t1\tsrc/a.ts\n10\t0\tsrc/b.ts\n')).toEqual([
      { path: 'src/a.ts', added: 3, deleted: 1 },
      { path: 'src/b.ts', added: 10, deleted: 0 },
    ])
  })

  it('counts a binary file as 0 added and 0 deleted', () => {
    expect(parseNumstat('-\t-\tassets/logo.png\n')).toEqual([{ path: 'assets/logo.png', added: 0, deleted: 0 }])
  })

  it('returns no rows for empty output', () => {
    expect(parseNumstat('')).toEqual([])
  })
})

describe('totals', () => {
  it('sums files, added and deleted', () => {
    expect(
      totals([
        { path: 'a', added: 3, deleted: 1 },
        { path: 'b', added: 10, deleted: 0 },
      ]),
    ).toEqual({ files: 2, added: 13, deleted: 1 })
  })
})
