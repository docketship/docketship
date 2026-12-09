import { defineConfig } from 'vitest/config'
import { join } from 'node:path'
import { dropGitRepoEnv } from './tests/helpers/git-env.js'
import { sweepAtRunStart } from './tests/helpers/tmp-sweep.js'

dropGitRepoEnv()
// #1683: the contract tests call tmpDir too, and this config has no tmp-setup.ts; the sweep removes what a killed run left.
sweepAtRunStart(join(import.meta.dirname, 'tests'))

export default defineConfig({
  // #1719: tests/helpers/tmp-setup.ts removes the directories the contract files make with tmpDir.
  test: { include: ['tests/contract/**/*.test.ts'], setupFiles: ['tests/helpers/tmp-setup.ts'], testTimeout: 30_000 },
})
