// #3307: the T3 Code range docketship supports, in one place. `docketship doctor`, `docs/t3-code.md`, the README and the client read it.

export const SUPPORTED_T3 = {
  /** The oldest T3 Code whose `/.well-known/t3/environment` reports `orchestrationProtocolVersion`. */
  minVersion: '0.0.44',
  /** The orchestration protocol the client in `src/t3/client.ts` speaks. */
  protocol: 2,
  /** The t3code commit and its version tag the contract tests run against (`README.md`, "Contract test"). */
  testedCommit: '337c5858c3',
  testedVersion: '0.1.8-nightly.20261105.4218',
} as const

/** The sentence `doctor` prints and `docs/t3-code.md` carries. */
export function supportedT3Range(): string {
  return `T3 Code ${SUPPORTED_T3.minVersion} or newer, orchestration protocol ${SUPPORTED_T3.protocol}`
}

/** Compares the leading `major.minor.patch` of two versions (a nightly suffix is ignored); negative when `a` is older. NaN when either has no such prefix. */
export function compareT3Versions(a: string, b: string): number {
  const parse = (version: string): number[] | null => {
    const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version)
    return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3])]
  }
  const left = parse(a)
  const right = parse(b)
  if (left === null || right === null) return Number.NaN
  for (let i = 0; i < 3; i += 1) if (left[i] !== right[i]) return left[i]! - right[i]!
  return 0
}
