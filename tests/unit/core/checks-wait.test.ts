import { describe, expect, it } from 'vitest'
import { prsOfChecksWait } from '../../../src/core/checks-wait.js'
import { pr, REPO, STORY } from '../../helpers/runtime-fixtures.js'

const own = pr()
const other = pr({ key: `pr:${REPO}#8`, number: 8, closes: [STORY] })

describe('prsOfChecksWait', () => {
  it('matches a pr row\'s own PR when the ending names none', () => {
    expect(prsOfChecksWait({ key: own.key, repo: REPO }, null, [other, own])).toEqual([own])
  })
  it('matches the PRs that close a story row when the ending names none', () => {
    expect(prsOfChecksWait({ key: STORY, repo: REPO }, null, [own, other])).toEqual([other])
  })
  it('matches the PR the ending names', () => {
    expect(prsOfChecksWait({ key: STORY, repo: REPO }, { repo: REPO, number: 7 }, [own, other])).toEqual([own])
  })
  it('falls back to the closing PRs when the ending names the row\'s own story', () => {
    expect(prsOfChecksWait({ key: STORY, repo: REPO }, { repo: '', number: 5 }, [own, other])).toEqual([other])
  })
  it('matches nothing for a pr row whose ending names a PR that is not listed', () => {
    expect(prsOfChecksWait({ key: own.key, repo: REPO }, { repo: REPO, number: 99 }, [own, other])).toEqual([])
  })
})
