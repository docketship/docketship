import { describe, expect, it } from 'vitest'
import {
  ALL_SELECTION,
  effectiveProjects,
  loadSelection,
  saveSelection,
  selectAll,
  selectNone,
  toggle } from '../../src/page/project-select.js'









import { memoryStorage } from '../helpers/memory-storage.js'

const known = [
  { project: '/p', label: 'p' },
  { project: '/q', label: 'q' },
  { project: '/r', label: 'r' },
]

describe('project-select', () => {
  it('defaults to "all" with no stored value', () => {
    expect(loadSelection(memoryStorage())).toEqual(ALL_SELECTION)
  })

  it('defaults to "all" when the stored value fails to parse', () => {
    const storage = memoryStorage()
    storage.setItem('picker.projects', 'not json')
    expect(loadSelection(storage)).toEqual(ALL_SELECTION)
  })

  it('round-trips an explicit selection through save and load', () => {
    const storage = memoryStorage()
    saveSelection(storage, { all: false, projects: new Set(['/p', '/q']) })
    expect(loadSelection(storage)).toEqual({ all: false, projects: new Set(['/p', '/q']) })
  })

  it('"all" includes every known project, including one added after the fact', () => {
    expect(effectiveProjects(ALL_SELECTION, known)).toEqual(['/p', '/q', '/r'])
    expect(effectiveProjects(ALL_SELECTION, [...known, { project: '/s', label: 's' }])).toEqual([
      '/p',
      '/q',
      '/r',
      '/s',
    ])
  })

  it('an explicit selection keeps only the known projects in it, dropping one that disappeared', () => {
    const selection = { all: false as const, projects: new Set(['/p', '/gone']) }
    expect(effectiveProjects(selection, known)).toEqual(['/p'])
  })

  it('toggling a project off "all" starts from the full set minus that project', () => {
    const next = toggle(ALL_SELECTION, '/q', known)
    expect(effectiveProjects(next, known)).toEqual(['/p', '/r'])
  })

  it('toggling every project back on collapses to "all"', () => {
    let selection = toggle(ALL_SELECTION, '/q', known)
    selection = toggle(selection, '/q', known)
    expect(selection).toEqual(ALL_SELECTION)
  })

  it('selectAll and selectNone', () => {
    expect(effectiveProjects(selectAll(), known)).toEqual(['/p', '/q', '/r'])
    expect(effectiveProjects(selectNone(), known)).toEqual([])
  })

})
