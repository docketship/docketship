// docketship#4743: the automation ledger's facts, read in one walk and kept while the ledger holds still.
import { describe, expect, it } from 'vitest'
import { buildLedgerFacts, LedgerFactsMemo, overlayFacts } from '../../../src/core/ledger-facts.ts'
import type { AutomationRecord } from '../../../src/core/model.ts'

const at = '2026-11-28T02:00:00.000Z'
const rec = (over: Partial<AutomationRecord> & { threadId: string; rule: string }): AutomationRecord => ({ key: null, value: null, at, status: 'sent', commandId: `${over.threadId}:${over.rule}:${String(over.key ?? '')}`, ...over }) as AutomationRecord

describe('buildLedgerFacts', () => {
  it('groups records by thread in ledger order and names the settle-cancelled, pending and stop-request facts', () => {
    const list = [
      rec({ threadId: 'a', rule: 'nudge' }),
      rec({ threadId: 'b', rule: 'settle-cancelled', status: 'pending' }),
      rec({ threadId: 'a', rule: 'stop-request', key: 'run-1', value: 'first' }),
      rec({ threadId: 'a', rule: 'stop-request', key: 'run-1', value: 'second' }),
      rec({ threadId: 'a', rule: 'stop-request', key: 'run-2', status: 'dropped' }),
      rec({ threadId: 'c', rule: 'settle-cancelled' }),
    ]
    const facts = buildLedgerFacts(list)
    expect(facts.get('a')?.map((r) => r.rule)).toEqual(['nudge', 'stop-request', 'stop-request', 'stop-request'])
    expect(facts.get('nobody')).toBeUndefined()
    expect(facts.settledCancelled('b')).toBe(true)
    expect(facts.settledCancelled('a')).toBe(false)
    expect(facts.pendingSettleCancelled.map((r) => r.threadId)).toEqual(['b'])
    expect(facts.stopFor('a', 'run-1')?.value, 'the newest record wins').toBe('second')
    expect(facts.stopFor('a', 'run-2'), 'a dropped stop-request is not a stop').toBeUndefined()
    expect(facts.records).toEqual(list)
    expect(facts.unnamed).toBe(false)
    expect(facts.hasCommandId('a:nudge:')).toBe(true)
  })

  it('reads each element of the source once', () => {
    let reads = 0
    const list = new Proxy([rec({ threadId: 'a', rule: 'nudge' }), rec({ threadId: 'b', rule: 'nudge' })], { get(target, prop, receiver) { if (typeof prop === 'string' && /^\d+$/.test(prop)) reads += 1; return Reflect.get(target, prop, receiver) as unknown } })
    const facts = buildLedgerFacts(list)
    facts.get('a')
    facts.records.filter(() => true)
    expect(reads).toBe(2)
  })

  it('reports a record with no command id', () => {
    expect(buildLedgerFacts([{ ...rec({ threadId: 'a', rule: 'nudge' }), commandId: undefined }]).unnamed).toBe(true)
  })
})

describe('overlayFacts', () => {
  it('lays the own records after the base, thread by thread, and lets an own stop-request win', () => {
    const base = buildLedgerFacts([rec({ threadId: 'a', rule: 'nudge' }), rec({ threadId: 'a', rule: 'stop-request', key: 'run-1', value: 'base' })])
    const own = [rec({ threadId: 'a', rule: 'wake', key: 'k' }), rec({ threadId: 'a', rule: 'stop-request', key: 'run-1', value: 'own' }), rec({ threadId: 'z', rule: 'settle-cancelled', status: 'pending' })]
    const facts = overlayFacts(base, own)
    expect(facts.records.map((r) => r.rule)).toEqual(['nudge', 'stop-request', 'wake', 'stop-request', 'settle-cancelled'])
    expect(facts.get('a')?.map((r) => r.value ?? r.rule)).toEqual(['nudge', 'base', 'wake', 'own'])
    expect(facts.get('z')?.length).toBe(1)
    expect(facts.stopFor('a', 'run-1')?.value).toBe('own')
    expect(facts.settledCancelled('z')).toBe(true)
    expect(facts.pendingSettleCancelled.map((r) => r.threadId)).toEqual(['z'])
    expect(facts.hasCommandId(own[0]!.commandId ?? '')).toBe(true)
    expect(base.records, 'the base is not changed').toHaveLength(2)
  })

  it('returns the base itself when there is nothing to lay over it', () => {
    const base = buildLedgerFacts([rec({ threadId: 'a', rule: 'nudge' })])
    expect(overlayFacts(base, [])).toBe(base)
  })
})

describe('LedgerFactsMemo', () => {
  it('serves the same facts for the same list, and builds again for another list or a list that grew', () => {
    const memo = new LedgerFactsMemo()
    const list = [rec({ threadId: 'a', rule: 'nudge' })]
    const first = memo.of(list)
    expect(memo.of(list)).toBe(first)
    list.push(rec({ threadId: 'b', rule: 'nudge' }))
    const grown = memo.of(list)
    expect(grown).not.toBe(first)
    expect(grown.get('b')?.length).toBe(1)
    expect(memo.of([...list])).not.toBe(grown)
  })
})
