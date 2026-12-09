import { ports } from './ports/index.js'

/**
 * LIVE-RELOAD (#79): the id `tsup.config.ts` stamps into the bridge bundle as `__PICKER_BUILD_ID__`.
 * It is the short SHA of the commit being built, so it changes whenever the build's commit changes
 * and stays equal across a restart onto the same build. `dev` when git cannot answer.
 */
export function gitBuildId(run: () => string = () => ports().git.runSync(['rev-parse', '--short', 'HEAD']).stdout): string {
  try {
    const sha = run().trim()
    return sha === '' ? 'dev' : sha
  } catch {
    return 'dev'
  }
}

/** `git describe --long` prints `<tag>-<commits since it>-g<sha>`; pipecraft's tags are `v<major>.<minor>.<patch>`. */
const DESCRIBED_TAG = /^(.*)-(\d+)-g[0-9a-f]+$/

/**
 * The version `tsup.config.ts` stamps into the bridge bundle as `__PICKER_VERSION__`. It is
 * pipecraft's release tag in the built commit's history (`git describe`), so the badge names a
 * version that tag on GitHub actually carries. A commit that is not itself tagged shows the tag it
 * sits on plus the commits since (`v0.6.1+12`) rather than claiming that tag; `dev` when git cannot
 * answer (a packed tarball, or a checkout with no tags fetched).
 */
export function gitTagVersion(run: () => string = () => ports().git.runSync(['describe', '--tags', '--long', '--match', 'v[0-9]*']).stdout): string {
  let described: string
  try {
    described = run().trim()
  } catch {
    return 'dev'
  }
  if (described === '') return 'dev'
  const match = DESCRIBED_TAG.exec(described)
  if (match === null) return described
  const tag = match[1]
  const commits = match[2]
  if (tag === undefined || commits === undefined) return described
  return commits === '0' ? tag : `${tag}+${commits}`
}
