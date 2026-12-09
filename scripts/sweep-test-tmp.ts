#!/usr/bin/env node
/**
 * scripts/sweep-test-tmp.ts
 *
 * #1683: `pnpm test:sweep-tmp [--dry-run] [--max-age-days N]` removes the test temp directories that killed runs and older test
 * versions left in the OS temp dir (`$TMPDIR`): a name that is a known test prefix plus six characters, older than N days (default 1).
 * Every test run does the same at its start (vitest.config.ts); this command is the one-time sweep for a temp dir that has already grown.
 * Node strips the types itself, so this file sticks to erasable TS syntax and node: builtins.
 */
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { knownTestPrefixes, sweepTestTmpDirs } from '../tests/helpers/tmp-sweep.ts'

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const ageIndex = args.indexOf('--max-age-days')
const days = ageIndex === -1 ? 1 : Number(args[ageIndex + 1])
if (!Number.isFinite(days) || days < 0) {
  console.error('usage: sweep-test-tmp.ts [--dry-run] [--max-age-days N]')
  process.exit(2)
}

const testsDir = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'tests')
const names = sweepTestTmpDirs(tmpdir(), Date.now(), knownTestPrefixes(testsDir), { maxAgeMs: days * 24 * 60 * 60 * 1000, dryRun })
if (dryRun) for (const name of names) console.log(name)
console.log(`${dryRun ? 'would remove' : 'removed'} ${names.length} directories from ${tmpdir()}`)
