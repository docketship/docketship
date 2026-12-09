import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { userTokenFile } from '../../src/github-app/user-token-store.js'
import { readJson, writeJson } from '../../src/state/json-file.js'
import { recordChoice } from '../../src/onboard/choices.js'
import { PrefsStore } from '../../src/state/prefs-store.js'
import { writeUpdaterState, writeUpdaterTick } from '../../src/producer/common/updater-state.js'
import { ReviewedStore } from '../../src/state/reviewed-store.js'
import { tmpDir } from '../helpers/tmp.js'

// #1409: the fsync is the property under test, so the spy wraps the real call.
const fsyncSync = vi.hoisted(() => vi.fn())
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  fsyncSync.mockImplementation(actual.fsyncSync)
  return { ...actual, fsyncSync }
})

const Schema = z.object({ name: z.string() }).strict()

beforeEach(() => {
  fsyncSync.mockClear()
})

describe('readJson (#1409)', () => {
  it('returns the parsed value a schema accepts', () => {
    const path = join(tmpDir('json-file-'), 'a.json')
    writeJson(path, { name: 'x' })
    expect(readJson(path, Schema, 'widget file')).toEqual({ name: 'x' })
  })

  it('names the label and the path when the file is missing', () => {
    const path = join(tmpDir('json-file-'), 'missing.json')
    expect(() => readJson(path, Schema, 'widget file')).toThrow(`cannot read widget file ${path}`)
  })

  it('names the label and the path when the file is not JSON', () => {
    const bad = join(tmpDir('json-file-'), 'bad.json')
    writeFileSync(bad, '{ nope')
    expect(() => readJson(bad, Schema, 'widget file')).toThrow(`widget file ${bad} is not JSON`)
  })

  it('names the label, the path and the bad key when the schema rejects the file', () => {
    const path = join(tmpDir('json-file-'), 'wrong.json')
    writeJson(path, { name: 7 })
    expect(() => readJson(path, Schema, 'widget file')).toThrow(new RegExp(`invalid widget file ${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*name`))
  })
})

describe('writeJson (#1409)', () => {
  it('writes the file at the mode asked and keeps a directory it creates private', () => {
    const dir = join(tmpDir('json-file-'), 'nested')
    const path = join(dir, 'secret.json')
    writeJson(path, { name: 'x' }, { mode: 0o600 })
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ name: 'x' })
  })
})

describe('every JSON writer fsyncs before its rename (#1409)', () => {
  const dir = () => tmpDir('json-file-')

  it('writeJson', () => {
    writeJson(join(dir(), 'a.json'), {})
    expect(fsyncSync).toHaveBeenCalledTimes(1)
  })

  it('userTokenFile.write', () => {
    userTokenFile(join(dir(), 'token.json')).write({ accessToken: 'a', refreshToken: 'r', expiresAt: 1 })
    expect(fsyncSync).toHaveBeenCalledTimes(1)
  })

  it('writeUpdaterState', () => {
    writeUpdaterState(dir(), { target: 'abc1234', phase: 'live', live: 'abc1234', at: '2026-11-02T00:00:00Z' })
    expect(fsyncSync).toHaveBeenCalledTimes(1)
  })

  it('writeUpdaterTick', () => {
    writeUpdaterTick(dir(), { at: '2026-11-02T00:00:00Z' })
    expect(fsyncSync).toHaveBeenCalledTimes(1)
  })

  it('recordChoice', () => {
    recordChoice(join(dir(), 'onboarding.json'), { untracked: 'a/b' })
    expect(fsyncSync).toHaveBeenCalledTimes(1)
  })

  it('PrefsStore and ReviewedStore saves', () => {
    new PrefsStore(join(dir(), 'prefs.json')).set('k', 'v')
    new ReviewedStore(join(dir(), 'reviewed.json')).mark('row', 'sha')
    expect(fsyncSync).toHaveBeenCalledTimes(2)
  })
})
