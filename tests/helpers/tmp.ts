// #1433: one temp-dir helper for every test. tests/helpers/tmp-setup.ts removes what tmpDir made, so a test file carries no cleanup code.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect } from 'vitest'

const perTest = new Set<string>()
const perFile = new Set<string>()

/** An empty directory under the OS temp dir, removed after the test that made it (after the file when made in beforeAll or at module scope). */
export function tmpDir(prefix = 'picker-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  // vitest sets currentTestName while a test and its beforeEach/afterEach hooks run; beforeAll and module scope leave it unset.
  ;(expect.getState().currentTestName === undefined ? perFile : perTest).add(dir)
  return dir
}

/** `tmpDir` with symlinks resolved, for a path compared to what git or process.cwd() prints (macOS puts the temp dir behind /var -> /private/var). */
export function realTmpDir(prefix = 'picker-test-'): string {
  return realpathSync(tmpDir(prefix))
}

/** A directory named `<pathPrefix>XXXXXX`, not registered for removal: the caller renames or removes it (git-fixture's template staging dir). */
export function unregisteredTmpDir(pathPrefix: string): string {
  return mkdtempSync(pathPrefix)
}

/** Removes the directories made during the test that just ended. Registered as a global afterEach by tmp-setup.ts. */
export function removeTestTmpDirs(): void {
  drain(perTest)
}

/** Removes every directory still registered. Registered as a global afterAll by tmp-setup.ts. */
export function removeFileTmpDirs(): void {
  drain(perTest)
  drain(perFile)
}

function drain(dirs: Set<string>): void {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs.clear()
}
