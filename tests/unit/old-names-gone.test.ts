import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('../..', import.meta.url))

function filesUnder(dir: string): string[] {
  return readdirSync(join(root, dir), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
}

// #1490 Done-when: `rg "t3-work-picker|T3_WORK_PICKER|com.example-owner.picker-" src launchd package.json .github` found only the Redis key prefix, which left with the Redis backend (#5127).
// #2348: install-bridge.sh refuses a LaunchDaemon of any `com.*.picker-bridge` label by glob, so it names no old label.
describe('the old package name, env prefix and launchd labels (#1490)', () => {
  const OLD_NAMES = /t3-work-picker|T3_WORK_PICKER|com\.example-owner\.picker-/

  it('appear in no file of src, launchd, .github or package.json', () => {
    const files = [...filesUnder('src'), ...filesUnder('launchd'), ...filesUnder('.github'), 'package.json']
    const hits = files.filter((file) => OLD_NAMES.test(readFileSync(join(root, file), 'utf8'))).sort()
    expect(hits).toEqual([])
  })
})
