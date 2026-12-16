// REGEX-286: the rendered contract shows a `docketship:waiting-on` marker for each of the seven wait forms, and the marker reads as the same wait as the legacy line.
import { describe, expect, it } from 'vitest'
import { payloadFromMarker } from '../../../packages/contracts/src/index.js'
import { readWaitingOn } from '../../../src/core/waiting-on.js'
import { ruleVars } from '../../../src/templates/templates.js'

const MARKER = /<!-- docketship:waiting-on .*? -->/g

/** The seven forms the contract lists: the legacy line and the marker the contract shows for it. */
const FORMS = [
  {
    form: 'CHECKS',
    kind: 'checks',
    legacy: 'WAITING ON CHECKS: tests',
    marker: '<!-- docketship:waiting-on {"kind":"checks","what":"tests","pr":null} -->',
  },
  {
    form: 'MERGE <ref>',
    kind: 'merge',
    legacy: 'WAITING ON MERGE #582: parser',
    marker: '<!-- docketship:waiting-on {"kind":"merge","ref":"#582","text":"parser"} -->',
  },
  {
    form: '#N',
    kind: 'merge',
    legacy: 'WAITING ON #582',
    marker: '<!-- docketship:waiting-on {"kind":"merge","ref":"#582","text":""} -->',
  },
  {
    form: '#children',
    kind: 'children',
    legacy: 'WAITING ON #children',
    marker: '<!-- docketship:waiting-on {"kind":"children"} -->',
  },
  {
    form: 'OWNER',
    kind: 'owner',
    legacy: 'WAITING ON OWNER: add the token',
    marker: '<!-- docketship:waiting-on {"kind":"owner","question":"add the token"} -->',
  },
  {
    form: 'PERSON @<login>',
    kind: 'person',
    legacy: 'WAITING ON PERSON @kiya-rah: answers',
    marker: '<!-- docketship:waiting-on {"kind":"person","login":"kiya-rah","text":"answers"} -->',
  },
  {
    form: 'UNTIL <date>',
    kind: 'until',
    legacy: 'WAITING ON UNTIL 2026-10-24: CI week',
    marker: '<!-- docketship:waiting-on {"kind":"until","date":"2026-10-24","text":"CI week"} -->',
  },
] as const

const contract = ruleVars().contract
const shown = contract.match(MARKER) ?? []

describe('the rendered contract shows a waiting-on marker for each wait form', () => {
  it('shows a marker for six forms and points the seventh (#N) at the MERGE marker; payloadFromMarker accepts every marker shown', () => {
    expect(shown).toHaveLength(FORMS.length - 1)
    expect(contract).toContain('The MERGE marker with `"text":""`')
    for (const marker of shown) expect(payloadFromMarker(marker), marker).not.toBeNull()
  })

  for (const { form, kind, marker } of FORMS) {
    it(`WAITING ON ${form}: the contract shows a ${kind} marker that payloadFromMarker accepts`, () => {
      // The #N form has no marker of its own: its bullet names the MERGE marker with an empty `text`, which is the marker below.
      if (form !== '#N') expect(shown).toContain(marker)
      expect(payloadFromMarker(marker)?.kind).toBe(kind)
    })
  }

  it('tells the thread to end with the marker as the last non-blank line', () => {
    expect(contract).toContain('`docketship:waiting-on`')
    expect(contract).toMatch(/last non-blank line/)
  })
})

describe('a message ending with the marker reads as the message ending with the legacy line', () => {
  for (const { form, legacy, marker } of FORMS) {
    it(`WAITING ON ${form}`, () => {
      const viaMarker = readWaitingOn(`Waiting on it.\n\n${marker}\n`)
      const viaLegacy = readWaitingOn(`Waiting on it.\n\n${legacy}\n`)
      expect(viaMarker).not.toBeNull()
      expect(viaMarker?.payload).toEqual(viaLegacy?.payload)
    })
  }
})
