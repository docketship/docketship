import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PrefsStore } from '../../src/state/prefs-store.js'
import { tmpDir } from '../helpers/tmp.js'

describe('PrefsStore', () => {
  it('returns {} on a nonexistent path', () => {
    const dir = tmpDir('picker-prefs-')
    const store = new PrefsStore(join(dir, 'does-not-exist.json'))
    expect(store.all()).toEqual({})
  })

  it('round-trips a set value through a fresh instance on the same path', () => {
    const dir = tmpDir('picker-prefs-')
    const path = join(dir, 'prefs.json')
    const store = new PrefsStore(path)
    store.set('groupBy', 'epic')
    expect(store.all()).toEqual({ groupBy: 'epic' })

    const reopened = new PrefsStore(path)
    expect(reopened.all()).toEqual({ groupBy: 'epic' })
  })
})

describe('PrefsStore disabled repos (#905)', () => {
  it('lists no disabled repo on a fresh path', () => {
    const dir = tmpDir('picker-prefs-')
    expect(new PrefsStore(join(dir, 'prefs.json')).disabledRepos()).toEqual([])
  })

  it('stores a repo lowercased, keeps the list sorted, and survives a reopen', () => {
    const dir = tmpDir('picker-prefs-')
    const path = join(dir, 'prefs.json')
    const store = new PrefsStore(path)
    store.setRepoEnabled('Acme/Widgets', false)
    store.setRepoEnabled('acme/gadgets', false)
    store.setRepoEnabled('acme/gadgets', false)
    expect(new PrefsStore(path).disabledRepos()).toEqual(['acme/gadgets', 'acme/widgets'])
    store.setRepoEnabled('ACME/WIDGETS', true)
    expect(new PrefsStore(path).disabledRepos()).toEqual(['acme/gadgets'])
    expect(store.isRepoEnabled('acme/widgets')).toBe(true)
    expect(store.isRepoEnabled('Acme/Gadgets')).toBe(false)
  })

  it('reads a malformed stored list as empty', () => {
    const dir = tmpDir('picker-prefs-')
    const path = join(dir, 'prefs.json')
    const store = new PrefsStore(path)
    store.set('repos:disabled', 'not json')
    expect(store.disabledRepos()).toEqual([])
  })
})
