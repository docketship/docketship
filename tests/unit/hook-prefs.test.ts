// The hook's view of prefs: a hub-backed bridge keeps them in the shared store, so the local file alone
// would miss the Settings switch. The bridge's `GET /api/me/prefs` answers when the file has no value.
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { readHookPrefs } from '../../src/hooks/hook-prefs.js'
import { realTmpDir } from '../helpers/tmp.js'

function home(config: Record<string, unknown>, prefs?: Record<string, string>): string {
  const dir = realTmpDir('hook-prefs-')
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ prefsPath: path.join(dir, 'prefs.json'), ...config }))
  if (prefs !== undefined) fs.writeFileSync(path.join(dir, 'prefs.json'), JSON.stringify(prefs))
  return dir
}

const fetchOf = (body: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status }))

describe('readHookPrefs', () => {
  it('returns the local file value without asking the bridge', async () => {
    const dir = home({}, { 'hooks:gh-app-write': 'off' })
    const fetch = fetchOf({ 'hooks:gh-app-write': 'on' })
    const prefs = await readHookPrefs({ configPath: path.join(dir, 'config.json'), fetch, timeoutMs: 50 })
    expect(prefs['hooks:gh-app-write']).toBe('off')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('asks the bridge when the file holds no value, and takes the bridge answer', async () => {
    const dir = home({ port: 8977 }, {})
    const fetch = fetchOf({ 'hooks:gh-app-write': 'off' })
    const prefs = await readHookPrefs({ configPath: path.join(dir, 'config.json'), fetch, timeoutMs: 50 })
    expect(prefs['hooks:gh-app-write']).toBe('off')
    expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:8977/api/me/prefs', expect.anything())
  })

  it('keeps the local map when the bridge fails', async () => {
    const dir = home({ port: 8977 }, { 'other:key': 'x' })
    const fetch = vi.fn(async () => {
      throw new Error('connection refused')
    })
    const prefs = await readHookPrefs({ configPath: path.join(dir, 'config.json'), fetch, timeoutMs: 50 })
    expect(prefs).toEqual({ 'other:key': 'x' })
  })

  it('reads a missing prefs file as empty', async () => {
    const dir = home({})
    const fetch = vi.fn(async () => new Response('{}', { status: 500 }))
    const prefs = await readHookPrefs({ configPath: path.join(dir, 'config.json'), fetch, timeoutMs: 50 })
    expect(prefs).toEqual({})
  })
})
