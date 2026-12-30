// #1601: drops each test file that passed before at the same inputs (tests/helpers/test-cache.ts) and prints the count.
import { join, resolve } from 'node:path'
import type { TestSpecification } from 'vitest/node'
import { DurationSequencer } from './duration-sequencer.js'
import { TREE_INPUT, TREE_START_ENV, envKey, globalInputsHash, lookupPass, mainCheckoutRoot, repoRelative, resultKey, treeMarker } from './test-cache.js'

type Spec = { moduleId: string; project: { name: string; config: { setupFiles?: string[] } } }

/** The store key a spec's result lives under. Shared with the reporter so both compute the same key. Only the spec's own
 * project's setup files go into it, so an affected run of one project finds the records a full run wrote. */
export function keyForSpec(spec: Spec, vitestVersion: string, root: string, globalHashCache?: Map<string, string>): string {
  return keyFor(spec, vitestVersion, root, process.env.DOCKETSHIP_PRE_PUSH, globalHashCache)
}

function keyFor(spec: Spec, vitestVersion: string, root: string, prePush: string | undefined, globalHashCache?: Map<string, string>): string {
  const testRel = repoRelative(root, spec.moduleId) ?? spec.moduleId
  const env = envKey({ vitestVersion, projectName: spec.project.name, prePush })
  const setup = (spec.project.config.setupFiles ?? []).map((file) => repoRelative(root, resolve(root, file))).filter((rel): rel is string => rel !== null)
  const setupKey = `${root}\0${setup.join('\0')}`
  let globalHash = globalHashCache?.get(setupKey)
  if (globalHash === undefined) {
    globalHash = globalInputsHash(root, setup)
    globalHashCache?.set(setupKey, globalHash)
  }
  return resultKey(testRel, env, globalHash)
}

/**
 * #5552: whether `spec` passed before at these inputs. A run under DOCKETSHIP_PRE_PUSH skips the wall-clock tests (#1370), so a pass recorded by a run without it
 * covers that run too, and the pre-push hook reuses what `pnpm test:affected` just wrote. The reverse does not hold: a pre-push pass skipped tests, so a run without
 * the variable looks under its own key only.
 */
export function passedBefore(cacheDir: string, spec: Spec, vitestVersion: string, root: string, prePush: string | undefined, caches?: { globalHash?: Map<string, string>; marker?: Map<string, string> }): boolean {
  if (lookupPass(cacheDir, keyFor(spec, vitestVersion, root, prePush, caches?.globalHash), root, caches?.marker)) return true
  return prePush !== undefined && lookupPass(cacheDir, keyFor(spec, vitestVersion, root, undefined, caches?.globalHash), root, caches?.marker)
}

export class CachingSequencer extends DurationSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const sorted = await super.sort(files)
    const { root } = this.ctx.config
    const cacheDir = join(mainCheckoutRoot(root), '.test-cache')
    const caches = { globalHash: new Map<string, string>(), marker: new Map<string, string>() }
    // Read once, before any test file runs: lookups of whole-worktree records reuse it, and the reporter compares it with the
    // worktree after the run.
    const tree = treeMarker(root)
    if (tree === null) delete process.env[TREE_START_ENV]
    else {
      process.env[TREE_START_ENV] = tree
      caches.marker.set(TREE_INPUT, tree)
    }
    const run = sorted.filter((spec) => !passedBefore(cacheDir, spec, this.ctx.version, root, process.env.DOCKETSHIP_PRE_PUSH, caches))
    console.log(`test cache: ${sorted.length - run.length} of ${sorted.length} files passed before at these inputs; running ${run.length}.`)
    return run
  }
}
