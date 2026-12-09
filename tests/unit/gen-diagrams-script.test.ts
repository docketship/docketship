import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'

describe('gen:diagrams script', () => {
  it('runs under plain node with type stripping and exits 0', () => {
    const run = () =>
      execFileSync(process.execPath, ['--experimental-strip-types', '--no-warnings', 'scripts/gen-diagrams.ts'], {
        cwd: new URL('../../packages/core/', import.meta.url),
        stdio: 'pipe',
      })
    expect(run).not.toThrow()
  })
})
