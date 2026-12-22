// reqts/frame-loader.md: the builds the frame server can serve. The current one is read from `assetsDir`, which the updater rewrites under a running server; the last few are kept in `keepDir` so a frame can
// go back to one; a preview sent from another machine takes over for an hour and is held in memory only.
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const KEPT_BUILDS = 3
const PREVIEW_MS = 60 * 60_000
const BUILD_ID = /^[0-9a-f]{16}$/

export interface FrameBuild {
  js: string
  css: string
}

export interface FrameVersions {
  /** The id a frame should run now: the preview's while one is on, else the current build's; null before any build exists. */
  current(): Promise<string | null>
  /** The current build's id, whatever is previewed. */
  live(): Promise<string | null>
  /** The files of an id this server still has. */
  build(id: string): Promise<FrameBuild | null>
  /** Shows `build` in place of the current one for an hour from now. */
  preview(build: FrameBuild): string
  endPreview(): void
}

const idOf = (...parts: string[]): string => {
  const hash = createHash('sha256')
  for (const part of parts) hash.update(part).update('\0')
  return hash.digest('hex').slice(0, 16)
}

async function readBuild(dir: string): Promise<FrameBuild | null> {
  try {
    const [js, css] = await Promise.all([readFile(join(dir, 'app.js'), 'utf8'), readFile(join(dir, 'app.css'), 'utf8')])
    return { js, css }
  } catch {
    return null
  }
}

export function createFrameVersions(opts: { assetsDir: string; keepDir?: string; now: () => number; log?: (line: string) => void }): FrameVersions {
  const { assetsDir, keepDir, now } = opts
  let last: { id: string; build: FrameBuild } | null = null
  let shown: { id: string; build: FrameBuild; until: number } | null = null

  /** Writes a build beside the kept ones and drops the oldest. A disk that refuses costs the fallback, never the page. */
  async function keep(id: string, build: FrameBuild): Promise<void> {
    if (keepDir === undefined) return
    try {
      const dir = join(keepDir, id)
      const draft = `${dir}.${process.pid}.tmp`
      await mkdir(draft, { recursive: true })
      await Promise.all([writeFile(join(draft, 'app.js'), build.js), writeFile(join(draft, 'app.css'), build.css), writeFile(join(draft, 'kept-at'), String(now()))])
      await rm(dir, { recursive: true, force: true })
      await rename(draft, dir)
      const kept = await Promise.all((await readdir(keepDir)).filter((name) => BUILD_ID.test(name)).map(async (name) => ({ name, at: Number(await readFile(join(keepDir, name, 'kept-at'), 'utf8').catch(() => '0')) })))
      await Promise.all(kept.sort((a, b) => b.at - a.at).slice(KEPT_BUILDS).map(({ name }) => rm(join(keepDir, name), { recursive: true, force: true })))
    } catch (error) {
      opts.log?.(`frame: the build was not kept for a fallback: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async function live(): Promise<string | null> {
    const [index, build] = await Promise.all([readFile(join(assetsDir, 'index.html'), 'utf8').catch(() => null), readBuild(join(assetsDir, 'assets'))])
    // A file is missing while the updater writes the next build: the last one stands until every file is there.
    if (index === null || build === null) return last?.id ?? null
    // index.html holds the loader, so a changed loader is a new version too.
    const id = idOf(index, build.js, build.css)
    if (last?.id !== id) {
      last = { id, build }
      await keep(id, build)
    }
    return id
  }

  const preview = (): typeof shown => (shown !== null && now() < shown.until ? shown : null)

  return {
    live,
    current: async () => preview()?.id ?? (await live()),
    async build(id) {
      const draft = preview()
      if (draft?.id === id) return draft.build
      if (last?.id === id) return last.build
      if (!BUILD_ID.test(id) || keepDir === undefined || !(await stat(join(keepDir, id)).then((s) => s.isDirectory(), () => false))) return null
      return readBuild(join(keepDir, id))
    },
    preview(build) {
      shown = { id: `p${idOf(build.js, build.css)}`, build, until: now() + PREVIEW_MS }
      return shown.id
    },
    endPreview() {
      shown = null
    },
  }
}
