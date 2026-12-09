// The owner's repo choice (2026-11-13): the pure helpers behind the header's repo selector.
import { describe, expect, it } from 'vitest'
import {
  ALL_REPOS, filterByRepo, hubReposParam, knownRepoNames, loadRepoFilter, parseReposParam, repoFilterLabel, repoOfKey, saveRepoFilter, selectNoRepos, toggleRepo, withReposParam,
} from '../../src/page/repo-filter.js'

const memory = (initial: Record<string, string> = {}) => {
  const held = { ...initial }
  return { held, getItem: (k: string) => held[k] ?? null, setItem: (k: string, v: string) => void (held[k] = v) }
}
const known = ['acme/app', 'acme/web', 'acme/docs']

describe('repo filter', () => {
  it('reads ?repos= as an explicit lower-cased set, and no key as no opinion', () => {
    expect(parseReposParam('?x=1')).toBeNull()
    expect(parseReposParam('?repos=Acme/App,acme/web')).toEqual({ all: false, repos: new Set(['acme/app', 'acme/web']) })
    expect(parseReposParam('?repos=')).toEqual({ all: false, repos: new Set() })
  })

  it('persists to storage and reads it back; the URL wins over storage', () => {
    const storage = memory()
    saveRepoFilter(storage, { all: false, repos: new Set(['acme/web']) })
    expect(loadRepoFilter(storage, '')).toEqual({ all: false, repos: new Set(['acme/web']) })
    expect(loadRepoFilter(storage, '?repos=acme/app')).toEqual({ all: false, repos: new Set(['acme/app']) })
    expect(loadRepoFilter(memory(), '')).toEqual(ALL_REPOS)
  })

  it('works with a storage that throws, and with a malformed stored value', () => {
    const broken = { getItem: () => { throw new Error('blocked') }, setItem: () => { throw new Error('blocked') } }
    expect(loadRepoFilter(broken, '')).toEqual(ALL_REPOS)
    expect(() => saveRepoFilter(broken, selectNoRepos())).not.toThrow()
    expect(loadRepoFilter(memory({ 'picker.repos': '{nope' }), '')).toEqual(ALL_REPOS)
  })

  it('writes the filter into a query string and keeps other keys', () => {
    expect(withReposParam('?repo=a/b', { all: false, repos: new Set(['acme/app', 'acme/web']) })).toBe('?repo=a/b&repos=acme/app,acme/web')
    expect(withReposParam('?repos=acme/app&x=1', ALL_REPOS)).toBe('?x=1')
    expect(withReposParam('?repos=acme/app', ALL_REPOS)).toBe('')
  })

  it('filters rows by repo in any case, and a key names its repo', () => {
    const rows = [{ repo: 'Acme/App' }, { repo: 'acme/web' }]
    expect(filterByRepo({ all: false, repos: new Set(['acme/app']) }, rows, (r) => r.repo)).toEqual([{ repo: 'Acme/App' }])
    expect(filterByRepo(ALL_REPOS, rows, (r) => r.repo)).toHaveLength(2)
    expect(repoOfKey('story:acme/app#7')).toBe('acme/app')
    expect(repoOfKey('env:acme/app@develop')).toBe('acme/app')
    expect(repoOfKey('hand:abc')).toBe('')
  })

  it('toggles from all, collapses back to all, and labels the button', () => {
    const two = toggleRepo(ALL_REPOS, 'acme/docs', known)
    expect(two).toEqual({ all: false, repos: new Set(['acme/app', 'acme/web']) })
    expect(repoFilterLabel(two, known)).toBe('2 of 3 repos')
    expect(toggleRepo(two, 'acme/docs', known)).toEqual(ALL_REPOS)
    expect(repoFilterLabel(ALL_REPOS, known)).toBe('All repos')
    expect(repoFilterLabel(selectNoRepos(), known)).toBe('0 of 3 repos')
  })

  it('gives the hub a repos list only when the filter narrows', () => {
    expect(hubReposParam(ALL_REPOS, known)).toBeNull()
    expect(hubReposParam({ all: false, repos: new Set(['acme/app']) }, known)).toBe('acme/app')
    expect(hubReposParam(selectNoRepos(), known)).toBe('')
    expect(hubReposParam({ all: false, repos: new Set(known) }, known)).toBeNull()
  })

  it('lists known repos once each, whatever the case', () => {
    expect(knownRepoNames(['acme/web', 'Acme/App', 'acme/app', ''])).toEqual(['Acme/App', 'acme/web'])
  })
})
