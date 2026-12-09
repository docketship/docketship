// A seeded generator (mulberry32): the same seed gives the same story scripts, thread behaviors and owner delays.
export interface Rng {
  /** A float in [0, 1). */
  next(): number
  /** An integer in [0, n). */
  int(n: number): number
  /** One entry of `weighted`, chosen by weight. */
  pick<T>(weighted: ReadonlyArray<readonly [T, number]>): T
}

export function createRng(seed: number): Rng {
  let a = seed >>> 0
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    next,
    int: (n) => Math.floor(next() * n),
    pick: (weighted) => {
      const total = weighted.reduce((sum, [, w]) => sum + w, 0)
      let at = next() * total
      for (const [value, w] of weighted) {
        at -= w
        if (at < 0) return value
      }
      return weighted[weighted.length - 1]![0]
    },
  }
}
