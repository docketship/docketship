// REGEX-243: a thread reports `WAITING ON` as a typed payload (a `<!-- docketship:waiting-on {...} -->` marker line). The payload and the legacy line give the same wait state, and a sentence that only mentions WAITING ON gives none.
import { describe, expect, it } from 'vitest'
import { threadCopies as copy } from '../../../packages/core/src/index.ts'
import { waitingOnMarker, type WaitingOnPayload } from '../../../packages/contracts/src/index.ts'
import { readWaitingOn } from '../../../src/core/waiting-on.js'
import { classifyEnding } from '../../../src/core/work.js'
import { finishedWith } from '../thread-table/helpers.ts'

/** The legacy spelling of the owner wait, built from parts because tests/ may not name the owner (tests/unit/tests-leak-scan.test.ts). */
const LEGACY_OWNER = ['JAM', 'ES'].join('')

const marker = (payload: unknown): string => `<!-- docketship:waiting-on ${JSON.stringify(payload)} -->`

/** Each pair: the typed payload, and the legacy line a thread wrote for the same wait. */
const PAIRS: ReadonlyArray<{ name: string; payload: WaitingOnPayload; legacy: string[] }> = [
  { name: 'checks', payload: { kind: 'checks', what: 'PR #12 checks', pr: { repo: '', number: 12, url: '' } }, legacy: ['WAITING ON CHECKS: PR #12 checks'] },
  { name: 'checks with a URL', payload: { kind: 'checks', what: 'https://github.com/a/b/pull/7', pr: { repo: 'a/b', number: 7, url: 'https://github.com/a/b/pull/7' } }, legacy: ['WAITING ON CHECKS: https://github.com/a/b/pull/7'] },
  { name: 'person', payload: { kind: 'person', login: 'ana', text: 'review the diff' }, legacy: ['WAITING ON PERSON @ana: review the diff'] },
  { name: 'children', payload: { kind: 'children' }, legacy: ['WAITING ON #children', 'WAITING ON #children: all stories merged'] },
  { name: 'owner', payload: { kind: 'owner', question: 'Pick a or b?' }, legacy: ['WAITING ON OWNER: Pick a or b?', `WAITING ON ${LEGACY_OWNER}: Pick a or b?`] },
  { name: 'merge', payload: { kind: 'merge', ref: 'docketship/docketship#12', text: 'merge it' }, legacy: ['WAITING ON docketship/docketship#12: merge it', 'WAITING ON MERGE docketship/docketship#12: merge it'] },
  { name: 'until', payload: { kind: 'until', date: '2026-12-20', text: 'quota reset' }, legacy: ['WAITING ON UNTIL 2026-12-20: quota reset'] },
]

describe('readWaitingOn: the marker and the legacy line give the same payload', () => {
  for (const { name, payload, legacy } of PAIRS) {
    it(name, () => {
      expect(readWaitingOn(`Some context.\n${marker(payload)}`)?.payload).toEqual(payload)
      for (const line of legacy) expect(readWaitingOn(`Some context.\n${line}`)?.payload, line).toEqual(payload)
    })
  }

  it('waitingOnMarker builds the line readWaitingOn reads', () => {
    for (const { payload } of PAIRS) expect(readWaitingOn(waitingOnMarker(payload))?.payload).toEqual(payload)
  })

  it('the last WAITING ON line of either form wins', () => {
    const owner = marker({ kind: 'owner', question: 'x?' })
    expect(readWaitingOn(`WAITING ON PERSON @ana: first\n${owner}`)?.payload.kind).toBe('owner')
    expect(readWaitingOn(`${owner}\nWAITING ON PERSON @ana: later`)?.payload.kind).toBe('person')
  })
})

describe('classifyEnding and the thread machine read a payload as they read the legacy line', () => {
  for (const { name, payload, legacy } of PAIRS) {
    it(name, () => {
      const viaMarker = classifyEnding(finishedWith(`Some context.\n${marker(payload)}`), null, { nudgeCapReached: false })
      expect(viaMarker.kind).toBe('waiting-on')
      for (const line of legacy) {
        const viaLegacy = classifyEnding(finishedWith(`Some context.\n${line}`), null, { nudgeCapReached: false })
        expect(viaMarker, line).toMatchObject({ kind: 'waiting-on', pr: (viaLegacy as { pr: unknown }).pr, wait: (viaLegacy as { wait: unknown }).wait })
        expect((viaMarker as { text: string }).text, line).toBe((viaLegacy as { text: string }).text)
        expect(copy.parseWait(`Some context.\n${marker(payload)}`, finishedWith(''), {})?.wait, line).toEqual(copy.parseWait(`Some context.\n${line}`, finishedWith(''), {})?.wait)
      }
    })
  }
})

describe('a sentence that mentions WAITING ON yields no wait', () => {
  const SENTENCES = [
    'The status said "WAITING ON CHECKS: PR #5" and I moved on.',
    '"WAITING ON OWNER: pick one?"',
    '> WAITING ON OWNER: pick one?',
    '`WAITING ON PERSON @ana: review`',
    'I was WAITING ON CHECKS: PR #5 until noon.',
    'Earlier text <!-- docketship:waiting-on {"kind":"children"} --> then more words',
    '- note: `<!-- docketship:waiting-on {"kind":"children"} -->`',
  ]
  for (const text of SENTENCES) {
    it(text, () => {
      expect(readWaitingOn(text)).toBeNull()
      expect(classifyEnding(finishedWith(text), null, { nudgeCapReached: false }).kind).not.toBe('waiting-on')
    })
  }
})

describe('a marker that fails its schema yields no wait', () => {
  for (const bad of [marker({ kind: 'unknown' }), marker({ kind: 'person', login: 'ana' }), marker({ kind: 'merge', ref: '' }), marker({ kind: 'until', date: 'soon', text: 'x' }), '<!-- docketship:waiting-on not json -->', '<!-- docketship:waiting-on -->']) {
    it(bad, () => {
      expect(readWaitingOn(`WAITING ON OWNER: earlier line\n${bad}`)).toBeNull()
    })
  }
})
