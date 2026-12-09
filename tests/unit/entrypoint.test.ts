import { symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { isEntrypoint } from '../../src/entrypoint.js'
import { realTmpDir } from '../helpers/tmp.js'

// #693: `npm link` puts a symlink on PATH. Node sets process.argv[1] to the symlink path
// but import.meta.url to the real file, so a plain URL comparison skipped main() and the
// linked `docketship` command exited 0 with no output.
describe('isEntrypoint', () => {
  // import.meta.url is always a real path; macOS tmpdir() sits behind the /var -> /private/var link.
  const dir = realTmpDir('entrypoint-')
  const real = join(dir, 'cli.js')
  const link = join(dir, 'docketship')
  writeFileSync(real, '')
  symlinkSync(real, link)
  const moduleUrl = pathToFileURL(real).href

  it('is true when argv[1] is the module file', () => {
    expect(isEntrypoint(moduleUrl, real)).toBe(true)
  })

  it('is true when argv[1] is a symlink to the module file', () => {
    expect(isEntrypoint(moduleUrl, link)).toBe(true)
  })

  it('is false when argv[1] is another file', () => {
    const other = join(dir, 'other.js')
    writeFileSync(other, '')
    expect(isEntrypoint(moduleUrl, other)).toBe(false)
  })

  it('is false when argv[1] is absent or missing on disk', () => {
    expect(isEntrypoint(moduleUrl, undefined)).toBe(false)
    expect(isEntrypoint(moduleUrl, join(dir, 'gone.js'))).toBe(false)
  })
})
