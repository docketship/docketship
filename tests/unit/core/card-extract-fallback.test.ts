// REGEX-246: a thread that ends with legacy prose (no `docketship:waiting-on` marker) reaches card-extract once per message; a second read of the same message reads the kept card.
import { describe, expect, it } from 'vitest'
import { createCardExtract } from '../../../packages/hub/src/card-extract.ts'
import type { CardExtract } from '../../../src/core/card-extract.ts'
import { extractKey, extractTargetOf } from '../../../src/core/card-extract.ts'
import { OWNER_WAIT, type Row } from '../../../src/core/model.ts'
import { readWaitingOn } from '../../../src/core/waiting-on.ts'
import { buildRow } from '../../fixtures/cards/shapes.ts'

const LEGACY_ENDING = [
  'The two readers disagree about the retry cap.',
  'WAITING ON OWNER: pick whether the client retries three times or five times before it gives up',
].join('\n')
const MARKED_ENDING = `<!-- docketship:waiting-on ${JSON.stringify({ kind: 'checks', what: 'PR #12 checks', pr: { repo: '', number: 12, url: '' } })} -->`

const extract: CardExtract = {
  kind: 'choice', question: 'Should the client retry three times or five times?', why: 'The cap decides when the webhook gives up.',
  choices: [{ label: 'Three times', description: 'gives up sooner', op: '' }, { label: 'Five times', description: 'waits longer', op: '' }],
  recommendedChoice: -1, reason: '', after: 'The thread sets the cap.', where: '', steps: [], commands: [], pasteBack: '',
}
const reply = { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(extract) }] }

/** A needs-you row whose ending the thread machine read from `message`. */
function rowEndingWith(message: string): Row {
  const read = readWaitingOn(message)
  if (read === null || read.payload.kind !== 'owner') throw new Error('the fixture message holds no owner wait')
  const thread = { threadId: 'dk.abc.1' }
  const state = { kind: 'busy', facts: { kind: 'ready' }, work: { kind: 'ended', thread, draining: false, ending: { kind: 'waiting-on', pr: null, text: read.payload.question, wait: { kind: OWNER_WAIT } } } } as never
  return buildRow({ slug: 'legacy', state } as never, 3) as unknown as Row
}

function harness() {
  const calls: string[] = []
  const service = createCardExtract({
    call: async (body) => {
      calls.push(body.messages[0]!.content)
      return reply
    },
    now: () => 0,
    warn: () => {},
  })
  return { service, calls }
}

describe('card-extract reads a legacy prose ending', () => {
  it('sends a legacy ending with no typed payload to the model once, and a second read of the same message reads the cache', async () => {
    const { service, calls } = harness()
    service.sync([rowEndingWith(LEGACY_ENDING)])
    await service.settled()
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('retries three times or five times')

    const target = extractTargetOf(rowEndingWith(LEGACY_ENDING))!
    expect(service.get(target)).toEqual(extract)

    service.sync([rowEndingWith(LEGACY_ENDING), rowEndingWith(LEGACY_ENDING)])
    await service.settled()
    expect(calls).toHaveLength(1)
    expect(service.get(target)).toEqual(extract)
  })

  it('keys the cache by the message, so a different message reaches the model again', async () => {
    const { service, calls } = harness()
    service.sync([rowEndingWith(LEGACY_ENDING)])
    await service.settled()
    const other = LEGACY_ENDING.replace('three times or five times', 'two times or four times')
    expect(extractKey(extractTargetOf(rowEndingWith(other))!)).not.toBe(extractKey(extractTargetOf(rowEndingWith(LEGACY_ENDING))!))
    service.sync([rowEndingWith(other)])
    await service.settled()
    expect(calls).toHaveLength(2)
  })

  it('makes no model call for a thread that ends in a typed payload', async () => {
    const { service, calls } = harness()
    expect(readWaitingOn(MARKED_ENDING)?.payload.kind).toBe('checks')
    const thread = { threadId: 'dk.abc.2' }
    const state = { kind: 'busy', facts: { kind: 'ready' }, work: { kind: 'ended', thread, draining: false, ending: { kind: 'waiting-on', pr: null, text: 'PR #12 checks', wait: { kind: 'checks', pr: null } } } } as never
    const typedChoices = rowEndingWith(LEGACY_ENDING)
    const withQuestions = { ...typedChoices, presentation: { ...typedChoices.presentation, decision: { ...typedChoices.presentation.decision!, questions: [{ question: 'Three or five retries?', header: 'Retries', multiSelect: false, options: [{ label: 'Three', description: 'gives up sooner' }, { label: 'Five', description: 'waits longer' }] }] } } } as Row
    service.sync([buildRow({ slug: 'typed', state } as never, 4) as unknown as Row, withQuestions])
    await service.settled()
    expect(calls).toHaveLength(0)
  })
})
