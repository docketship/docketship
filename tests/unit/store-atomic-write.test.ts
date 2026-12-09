// #896: the bridge's JSON stores write by temp file and rename, and a corrupt file is kept aside and read as empty instead of stopping startup.
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { PrefsStore } from '../../src/state/prefs-store.js'
import { ReviewedStore } from '../../src/state/reviewed-store.js'
import { tmpDir } from '../helpers/tmp.js'

const dirOf = () => tmpDir('store-atomic-')
const corruptFiles = (dir: string, name: string) => readdirSync(dir).filter((f) => f.startsWith(`${name}.corrupt-`))

describe('a corrupt store file', () => {
  it('PrefsStore starts empty, warns with the path, and keeps the bad file as .corrupt-*', () => {
    const dir = dirOf()
    const path = join(dir, 'prefs.json')
    writeFileSync(path, '{"groupBy": "epi')
    const warn = vi.fn()
    const store = new PrefsStore(path, warn)
    expect(store.all()).toEqual({})
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain(path)
    expect(corruptFiles(dir, 'prefs.json')).toHaveLength(1)
  })

  it('PrefsStore treats a schema failure the same way', () => {
    const dir = dirOf()
    const path = join(dir, 'prefs.json')
    writeFileSync(path, '{"groupBy": 3}')
    const warn = vi.fn()
    expect(new PrefsStore(path, warn).all()).toEqual({})
    expect(corruptFiles(dir, 'prefs.json')).toHaveLength(1)
  })

  it('ReviewedStore starts empty, warns with the path, and keeps the bad file as .corrupt-*', () => {
    const dir = dirOf()
    const path = join(dir, 'reviewed.json')
    writeFileSync(path, '{"a#1": "abc')
    const warn = vi.fn()
    const store = new ReviewedStore(path, warn)
    expect(store.get('a#1')).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain(path)
    expect(corruptFiles(dir, 'reviewed.json')).toHaveLength(1)
  })

})

describe('PrefsStore and the page cache', () => {
  it('drops picker:cache on load and rewrites the file without it', () => {
    const dir = dirOf()
    const path = join(dir, 'prefs.json')
    writeFileSync(path, JSON.stringify({ groupBy: 'epic', 'picker:cache': 'x'.repeat(100) }))
    const store = new PrefsStore(path)
    expect(store.all()).toEqual({ groupBy: 'epic' })
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ groupBy: 'epic' })
  })

  it('leaves a file without picker:cache untouched', () => {
    const dir = dirOf()
    const path = join(dir, 'prefs.json')
    writeFileSync(path, '{"groupBy":"epic"}')
    new PrefsStore(path)
    expect(readFileSync(path, 'utf8')).toBe('{"groupBy":"epic"}')
  })
})

describe('a write replaces the file by rename', () => {
  // A rename gives the file a new inode; an in-place write keeps the old one, so a crash mid-write truncates it.
  it('PrefsStore.set changes the inode', () => {
    const path = join(dirOf(), 'prefs.json')
    writeFileSync(path, '{}')
    const before = statSync(path).ino
    new PrefsStore(path).set('a', 'b')
    expect(statSync(path).ino).not.toBe(before)
  })

  it('ReviewedStore.mark changes the inode', () => {
    const path = join(dirOf(), 'reviewed.json')
    writeFileSync(path, '{}')
    const before = statSync(path).ino
    new ReviewedStore(path).mark('a#1', 'sha')
    expect(statSync(path).ino).not.toBe(before)
  })
})

describe('a write leaves no partial file', () => {
  it('PrefsStore.set leaves only the target file', () => {
    const dir = dirOf()
    const path = join(dir, 'prefs.json')
    new PrefsStore(path).set('a', 'b')
    expect(readdirSync(dir)).toEqual(['prefs.json'])
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ a: 'b' })
  })

  it('ReviewedStore.mark leaves only the target file', () => {
    const dir = dirOf()
    const path = join(dir, 'reviewed.json')
    new ReviewedStore(path).mark('a#1', 'sha')
    expect(readdirSync(dir)).toEqual(['reviewed.json'])
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ 'a#1': 'sha' })
  })
})

describe('#896: PrefsStore.set drops the page row cache', () => {
  it('an old tab that PUTs picker:cache leaves prefs.json without it', () => {
    const dir = tmpDir('prefs-cache-set-')
    const path = join(dir, 'prefs.json')
    const store = new PrefsStore(path)
    store.set('groupBy', 'epic')
    store.set('picker:cache', '{"rows":[]}')
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ groupBy: 'epic' })
    expect(store.all()).toEqual({ groupBy: 'epic' })
  })
})
