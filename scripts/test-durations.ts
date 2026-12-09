#!/usr/bin/env node
/**
 * scripts/test-durations.ts
 *
 * #919: writes tests/test-durations.json, the per-file CI durations the duration sequencer (tests/helpers/duration-sequencer.ts)
 * uses to split test files across runners. Feed it the log of a CI run that ran the full suite:
 *   gh run view <run id> --log | node --experimental-strip-types scripts/test-durations.ts [--merge] [--out <file>]
 * A file that ran on several runners keeps its longest duration. --merge keeps the --out file's entries for files the log does not
 * name, so the log of a PR-shaped run can refresh the files it ran. (Node strips the types itself, so this file sticks to
 * erasable TS syntax and node: builtins.)
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// A vitest summary line: "✓  components  tests/unit/page-row-expand.test.tsx (38 tests) 2581ms". Per-test lines name no test file.
const SUMMARY = /\b(tests\/\S+\.test\.tsx?) \([^)]*\) (\d+)ms/

export function parseDurations(log: string): Record<string, number> {
  const durations: Record<string, number> = {}
  for (const line of log.replace(/\x1b\[[0-9;]*m/g, '').split('\n')) {
    const match = SUMMARY.exec(line)
    if (!match) continue
    const file = match[1] as string
    durations[file] = Math.max(durations[file] ?? 0, Number(match[2]))
  }
  return durations
}

function main(argv: string[]): number {
  const outAt = argv.indexOf('--out')
  const out = outAt >= 0 && argv[outAt + 1] ? (argv[outAt + 1] as string) : fileURLToPath(new URL('../tests/test-durations.json', import.meta.url))
  const kept = argv.includes('--merge') && existsSync(out) ? (JSON.parse(readFileSync(out, 'utf8')) as Record<string, number>) : {}
  const durations = { ...kept, ...parseDurations(readFileSync(0, 'utf8')) }
  const sorted = Object.fromEntries(Object.keys(durations).sort().map((file) => [file, durations[file]]))
  writeFileSync(out, `${JSON.stringify(sorted, null, 2)}\n`)
  console.log(`test-durations: wrote ${Object.keys(sorted).length} test files to ${out}`)
  return 0
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)))
}
