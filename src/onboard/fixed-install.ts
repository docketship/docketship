// docketship#5178: `npx docketship setup` and `npx docketship join` run docketship out of npm's npx cache (`~/.npm/_npx/<hash>/node_modules/docketship/dist/cli.js`), which npm prunes; a service that
// names that file then restarts a missing file every 30 s. Both commands copy the npx folder's whole `node_modules` tree (the package and its resolved runtime dependencies) to
// `~/.local/share/docketship/<version>/node_modules` before it writes any service file, and the services and skill links name the copy. Pure: the store does the file work
// (`src/adapters/fixed-install-live.ts`).
import { dirname, join } from 'node:path'

/** The path segment npm's npx cache puts in every package it runs. */
const NPX_SEGMENT = '/_npx/'

/** The file effects on the folder setup installs copies into. */
export interface FixedInstallStore {
  /** `~/.local/share/docketship`: one folder per version. */
  root: string
  /** The `version` in `<packageRoot>/package.json`, or undefined when the file is missing, unreadable or names no usable version. */
  versionOf(packageRoot: string): string | undefined
  /** True when `path` exists. */
  exists(path: string): boolean
  /** Copies the `nodeModules` tree to `<dir>/node_modules` through a partial sibling of `dir`, then renames it to `dir`. On failure it removes the partial folder and answers why. */
  copy(nodeModules: string, dir: string): { ok: true } | { ok: false; message: string }
  /** The entry names in `root`; empty when it does not exist. */
  list(): string[]
  /** Removes a folder tree; a missing one is not an error. */
  remove(path: string): void
}

/** Where the npx-run package sits: its `node_modules` folder and the package's own folder. */
interface NpxInstall {
  nodeModules: string
  packageRoot: string
}

/** The npx folder `cliPath` runs from, or undefined when `cliPath` is not under npm's npx cache (a global install, a checkout). */
function npxInstallOf(cliPath: string): NpxInstall | undefined {
  if (!cliPath.includes(NPX_SEGMENT)) return undefined
  const packageRoot = dirname(dirname(cliPath))
  const nodeModules = dirname(packageRoot)
  return nodeModules.endsWith('/node_modules') ? { nodeModules, packageRoot } : undefined
}

/** What setup installs and runs for one npx run: the version folder, the cli.js inside it and the package folder skills link into. */
export interface FixedInstall {
  version: string
  dir: string
  cliPath: string
  packageRoot: string
  /** The npx `node_modules` folder the copy reads. */
  from: string
}

/** What an install does about the npx cache: `fixed` is undefined for a run outside it (its services run its own cli.js); `present` is true when the version folder already holds the copy.
 * `ok: false` names the `package.json` that gave no version. */
export type FixedResolution = { ok: true; fixed: (FixedInstall & { present: boolean }) | undefined } | { ok: false; packageJson: string }

/** The fixed install `cliPath`'s run needs, which `setup` and `join` both ask before they write anything. Reads only. */
export function resolveFixedInstall(store: FixedInstallStore, cliPath: string): FixedResolution {
  const npx = npxInstallOf(cliPath)
  if (npx === undefined) return { ok: true, fixed: undefined }
  const version = store.versionOf(npx.packageRoot)
  if (version === undefined) return { ok: false, packageJson: join(npx.packageRoot, 'package.json') }
  const fixed = fixedInstallFor(store.root, npx, cliPath, version)
  return { ok: true, fixed: { ...fixed, present: store.exists(fixed.cliPath) } }
}

/** The fixed install for an npx run of `version`: `<root>/<version>/node_modules/...`, the same path below `node_modules` as the npx copy. */
function fixedInstallFor(root: string, npx: NpxInstall, cliPath: string, version: string): FixedInstall {
  const dir = join(root, version)
  const modules = join(dir, 'node_modules')
  return { version, dir, from: npx.nodeModules, cliPath: join(modules, cliPath.slice(npx.nodeModules.length)), packageRoot: join(modules, npx.packageRoot.slice(npx.nodeModules.length)) }
}

/** docketship#5206: the folder name a killed copy leaves (`<version>.partial-<pid>`, `src/adapters/fixed-install-live.ts`). */
const PARTIAL = /\.partial-\d+$/
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

/** Orders two version folder names by major, minor and patch as numbers; a release sorts above its own prerelease. A name that is no version sorts below every version. */
function compareVersions(a: string, b: string): number {
  const left = SEMVER.exec(a)
  const right = SEMVER.exec(b)
  if (left === null || right === null) return left === right ? 0 : left === null ? -1 : 1
  for (const part of [1, 2, 3]) {
    const diff = Number(left[part]) - Number(right[part])
    if (diff !== 0) return diff
  }
  const [pre1, pre2] = [left[4], right[4]]
  if (pre1 === pre2) return 0
  if (pre1 === undefined) return 1
  if (pre2 === undefined) return -1
  return pre1 < pre2 ? -1 : 1
}

/** docketship#5206: the package folder (`<root>/<version>/node_modules/docketship`) of the newest complete fixed copy, or undefined when `setup` has made none. A folder with no `dist/cli.js`, a partial copy and a name that is no version do not count. */
export function newestFixedPackageRoot(store: FixedInstallStore): string | undefined {
  const complete = store
    .list()
    .filter((name) => SEMVER.test(name) && !PARTIAL.test(name) && store.exists(join(store.root, name, 'node_modules', 'docketship', 'dist', 'cli.js')))
    .sort(compareVersions)
  const newest = complete.at(-1)
  return newest === undefined ? undefined : join(store.root, newest, 'node_modules', 'docketship')
}
