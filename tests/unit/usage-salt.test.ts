// #3313: `~/.config/docketship/usage-salt` holds one random value per install; the first read creates it and every later read returns the same value.
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadUsageSalt, usageSaltFor } from '../../src/adapters/usage-salt.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-salt-'))
  dirs.push(dir)
  return dir
}

describe('loadUsageSalt', () => {
  it('creates the file, including its missing parent directory, with 64 hex characters readable by the owner only', () => {
    const path = join(tmp(), 'config', 'usage-salt')
    const salt = loadUsageSalt(path)
    expect(salt).toMatch(/^[0-9a-f]{64}$/)
    expect(readFileSync(path, 'utf8').trim()).toBe(salt)
    expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  it('returns the stored value on a later read and leaves the file alone', () => {
    const path = join(tmp(), 'usage-salt')
    const first = loadUsageSalt(path)
    expect(loadUsageSalt(path)).toBe(first)
  })

  it('returns a value copied in from another machine, trimmed, and does not rewrite the file', () => {
    const path = join(tmp(), 'usage-salt')
    writeFileSync(path, 'copied-salt\n')
    expect(loadUsageSalt(path)).toBe('copied-salt')
    expect(readFileSync(path, 'utf8')).toBe('copied-salt\n')
  })

  it('gives two installs two different values', () => {
    expect(loadUsageSalt(join(tmp(), 'usage-salt'))).not.toBe(loadUsageSalt(join(tmp(), 'usage-salt')))
  })
})

// docketship#3345: a machine with a `usage-salt` file keeps it; one without takes the hub's salt and writes nothing.
describe('usageSaltFor', () => {
  it('takes the hub salt when no file exists, and does not create the file', () => {
    const path = join(tmp(), 'usage-salt')
    expect(usageSaltFor(path, 'hub-salt')).toBe('hub-salt')
    expect(existsSync(path)).toBe(false)
  })

  it('keeps the file\'s salt over the hub salt, so keys reported before this change stay the same', () => {
    const path = join(tmp(), 'usage-salt')
    writeFileSync(path, 'file-salt\n')
    expect(usageSaltFor(path, 'hub-salt')).toBe('file-salt')
  })

  it('creates the file when no hub salt is known (a hub that predates the salt)', () => {
    const path = join(tmp(), 'usage-salt')
    const salt = usageSaltFor(path, undefined)
    expect(salt).toMatch(/^[0-9a-f]{64}$/)
    expect(readFileSync(path, 'utf8').trim()).toBe(salt)
  })
})
