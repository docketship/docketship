// #1601: after a run, writes a cache entry for each test file that passed (tests/helpers/test-cache.ts).
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Reporter, TestModule, Vitest } from 'vitest/node'
import { keyForSpec } from './test-cache-sequencer.js'
import { RUN_DIR_ENV, RUN_OWNER_ENV, RUN_START_ENV, TREE_INPUT, TREE_START_ENV, editedSince, mainCheckoutRoot, recordFileName, recordPass, repoRelative, snapshotInputs, treeMarker, type CacheEntry, type WorkerRecord } from './test-cache.js'

interface GraphNode {
  file?: string | null
  id?: string | null
  importedModules?: Iterable<GraphNode>
}
interface Env {
  moduleGraph: { getModuleById(id: string): GraphNode | undefined }
}

/** Every file a module reaches, over all vite environments of its project. */
function closureOf(project: TestModule['project'], entries: string[]): string[] {
  const envs = Object.values((project.vite as unknown as { environments: Record<string, Env> }).environments)
  const seen = new Set<string>()
  const walk = (node: GraphNode | undefined) => {
    const file = node?.file ?? node?.id
    if (!node || !file || seen.has(file)) return
    seen.add(file)
    for (const next of node.importedModules ?? []) walk(next)
  }
  for (const env of envs) for (const entry of entries) walk(env.moduleGraph.getModuleById(entry))
  return [...seen].map((file) => file.split('?')[0] as string)
}

export default class TestCacheReporter implements Reporter {
  private ctx!: Vitest

  onInit(ctx: Vitest): void {
    this.ctx = ctx
  }

  async onTestRunEnd(modules: ReadonlyArray<TestModule>, unhandledErrors: ReadonlyArray<unknown>): Promise<void> {
    const runDir = process.env[RUN_DIR_ENV]
    if (!runDir || process.env[RUN_OWNER_ENV] !== String(process.pid)) return
    try {
      if (unhandledErrors.length > 0) return
      const { root } = this.ctx.config
      const cacheDir = join(mainCheckoutRoot(root), '.test-cache')
      const startMs = Number(process.env[RUN_START_ENV] ?? 0)
      try {
        this.write(modules, runDir, cacheDir, root, startMs)
      } catch (error) {
        console.error(`test cache: could not write records: ${error instanceof Error ? error.message : String(error)}`)
      }
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  }

  private write(modules: ReadonlyArray<TestModule>, runDir: string, cacheDir: string, root: string, startMs: number): Array<{ key: string; entry: CacheEntry }> {
    const written: Array<{ key: string; entry: CacheEntry }> = []
    // Read once per run, and only when some passing file spawned a child.
    let tree: string | null | undefined
    for (const mod of modules) {
      if (mod.state() !== 'passed') continue
      const file = join(runDir, recordFileName(mod.moduleId))
      if (!existsSync(file)) continue
      const record = JSON.parse(readFileSync(file, 'utf8')) as WorkerRecord
      if (record.uncacheable) {
        // Its child's reads cannot be listed, so the record names the whole worktree: the pass holds until any repo file changes.
        // The marker must equal the one the sequencer read before the run, or a file changed under the tests. Content is
        // compared, not mtime, because tests/unit/gen-diagrams-script.test.ts rewrites packages/core/diagrams/ with the same text.
        if (tree === undefined) tree = treeMarker(root)
        const test = repoRelative(root, mod.moduleId)
        if (!tree || tree !== process.env[TREE_START_ENV] || test === null) continue
        const inputs = { ...snapshotInputs(root, { files: [], dirs: [], exists: [] }, [mod.moduleId]), [TREE_INPUT]: tree }
        const key = keyForSpec(mod, this.ctx.version, root)
        recordPass(cacheDir, key, { test, inputs })
        written.push({ key, entry: { test, inputs } })
        continue
      }
      const setupAbs = (mod.project.config.setupFiles ?? []).map((f) => resolve(root, f))
      const reached = closureOf(mod.project, [mod.moduleId, ...setupAbs]).filter((f) => repoRelative(root, f) !== null)
      const inputs = snapshotInputs(root, record, [mod.moduleId, ...reached])
      if (editedSince(root, inputs, startMs)) continue
      const key = keyForSpec(mod, this.ctx.version, root)
      const entry = { test: repoRelative(root, mod.moduleId) ?? mod.moduleId, inputs }
      recordPass(cacheDir, key, entry)
      written.push({ key, entry })
    }
    return written
  }
}
