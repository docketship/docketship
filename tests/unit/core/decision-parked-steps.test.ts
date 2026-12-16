// docketship#279: a thread that ended waiting on the owner while the issue holds a `## Parked` note keeps that note on the card: its commands, paths and links show under
// "From the thread's last message", and its full words ride along as the thread's words, before any model has read the card.
import { describe, expect, it } from 'vitest'
import { decisionFor } from '../../../src/core/decision.js'
import { OWNER_WAIT, type Presentation, type RowState } from '../../../src/core/model.js'

const FENCE = '```'
const DETAIL = [
  'Run the dry run from inside the VPC.',
  '',
  'The script is `services/api/scripts/data_parity.py` and the endpoint is docs-prod.cluster-abc.us-east-1.rds.amazonaws.com.',
  '',
  `${FENCE}bash`,
  'cd services/api && python scripts/data_parity.py --dry-run',
  FENCE,
  '',
  'Runbook: https://wiki.example.com/runbooks/data-parity',
].join('\n')
const WAIT = 'Provide a network path and a read-only login to the private database, or run the dry run from inside the VPC'
const ended = (facts: object, ending: object = { kind: 'waiting-on', pr: null, text: WAIT, wait: { kind: OWNER_WAIT } }): RowState => ({
  kind: 'busy', facts, work: { kind: 'ended', thread: { threadId: 't' }, draining: false, ending },
}) as unknown as RowState
const pres = (): Presentation => ({ section: 'needs-you', need: 'answer', label: WAIT, actions: [{ op: 'reply' }, { op: 'settle' }] }) as unknown as Presentation
const parked = (detail: string = DETAIL, need = 'answer'): RowState => ended({ kind: 'needs-owner', need, detail })

describe('a waiting-on thread keeps the parked issue note (docketship#279)', () => {
  it('lists the note\'s command, repo path and link under the last message', () => {
    const d = decisionFor(parked(), pres(), { title: 'Check the data parity' })
    expect(d.lastMessage?.commands).toContain('cd services/api && python scripts/data_parity.py --dry-run')
    expect(d.lastMessage?.paths).toContain('services/api/scripts/data_parity.py')
    expect(d.lastMessage?.links).toContain('https://wiki.example.com/runbooks/data-parity')
  })

  it('merges the note\'s steps with the steps the waiting message carries, each once', () => {
    const steps = { commands: ['cd services/api && python scripts/data_parity.py --dry-run', 'aws sts get-caller-identity'], paths: [], links: [] }
    const d = decisionFor(ended({ kind: 'needs-owner', need: 'answer', detail: DETAIL }, { kind: 'waiting-on', pr: null, text: WAIT, wait: { kind: OWNER_WAIT }, steps }), pres(), { title: 'Check the data parity' })
    expect(d.lastMessage?.commands).toEqual(['cd services/api && python scripts/data_parity.py --dry-run', 'aws sts get-caller-identity'])
    expect(d.lastMessage?.paths).toContain('services/api/scripts/data_parity.py')
  })

  it('shows the full parked words as the thread\'s words', () => {
    const d = decisionFor(parked(), pres(), { title: 'Check the data parity' })
    expect(d.threadQuestion).toContain('Run the dry run from inside the VPC.')
    expect(d.threadQuestion).toContain('services/api/scripts/data_parity.py')
    expect(d.threadQuestion).toContain('docs-prod.cluster-abc.us-east-1.rds.amazonaws.com')
  })

  it('writes the thread\'s words as you, with no raw 40-character hash or tracker heading', () => {
    const detail = `The ## Parked list says Alex Rivera must run the dry run at ${'a'.repeat(40)}.`
    const d = decisionFor(parked(detail), pres(), { title: 'Check the data parity' })
    expect(d.threadQuestion).not.toContain('a'.repeat(40))
    expect(d.threadQuestion).not.toContain('## Parked')
  })

  it('adds no thread\'s words when the parked note says what the card already asks', () => {
    const d = decisionFor(parked(WAIT), pres(), { title: 'Check the data parity' })
    expect(d.threadQuestion).toBeUndefined()
  })

  it('adds no thread\'s words for an empty note, a note that is not an answer, or a thread that is not waiting on the owner', () => {
    expect(decisionFor(parked('   '), pres(), { title: 'Check the data parity' }).threadQuestion).toBeUndefined()
    expect(decisionFor(parked(DETAIL, 'decision'), pres(), { title: 'Check the data parity' }).threadQuestion).toBeUndefined()
    const question = ended({ kind: 'needs-owner', need: 'answer', detail: DETAIL }, { kind: 'question', text: WAIT })
    expect(decisionFor(question, pres(), { title: 'Check the data parity' }).threadQuestion).toBeUndefined()
  })
})
