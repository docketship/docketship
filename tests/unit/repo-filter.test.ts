// The pure helpers that narrow a page to the repos that are on.
import { describe, expect, it } from 'vitest'
import { filterByRepo, hubReposParam, knownRepoNames, repoOfKey } from '../../src/page/repo-filter.js'
import { filterOfSwitches } from '../../src/page/repo-switches.js'

const ALL_REPOS = { all: true } as const
const known = ['acme/app', 'acme/web', 'acme/docs']

describe('repo filter', () => {
  it('shows every repo until the hub has answered or while all are on, and only the ones that are on otherwise', () => {
    expect(filterOfSwitches(null)).toEqual(ALL_REPOS)
    expect(filterOfSwitches([{ repo: 'acme/app', enabled: true }])).toEqual(ALL_REPOS)
    expect(filterOfSwitches([{ repo: 'Acme/App', enabled: true }, { repo: 'acme/web', enabled: false }])).toEqual({ all: false, repos: new Set(['acme/app']) })
  })

  it('filters rows by repo in any case, and a key names its repo', () => {
    const rows = [{ repo: 'Acme/App' }, { repo: 'acme/web' }]
    expect(filterByRepo({ all: false, repos: new Set(['acme/app']) }, rows, (r) => r.repo)).toEqual([{ repo: 'Acme/App' }])
    expect(filterByRepo(ALL_REPOS, rows, (r) => r.repo)).toHaveLength(2)
    expect(repoOfKey('story:acme/app#7')).toBe('acme/app')
    expect(repoOfKey('env:acme/app@develop')).toBe('acme/app')
    expect(repoOfKey('hand:abc')).toBe('')
  })

  it('gives the hub a repos list only when the filter narrows', () => {
    expect(hubReposParam(ALL_REPOS, known)).toBeNull()
    expect(hubReposParam({ all: false, repos: new Set(['acme/app']) }, known)).toBe('acme/app')
    expect(hubReposParam({ all: false, repos: new Set<string>() }, known)).toBe('')
    expect(hubReposParam({ all: false, repos: new Set(known) }, known)).toBeNull()
  })

  it('lists known repos once each, whatever the case', () => {
    expect(knownRepoNames(['acme/web', 'Acme/App', 'acme/app', ''])).toEqual(['Acme/App', 'acme/web'])
  })
})
