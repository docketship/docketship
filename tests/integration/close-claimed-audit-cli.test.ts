// docketship#3248: `docketship close-claimed-audit` lists the stories the hub's `close-claimed` rule closed and says which closes came from a thread that did not build the story. It reopens nothing.
import { describe, expect, it } from 'vitest'
import { closeClaimedAuditMain, type CloseClaimedAuditIo } from '../../src/cli/commands/close-claimed-audit-cli.js'

const NOW = new Date('2026-11-13T12:00:00.000Z')
const event = (subject: string, at: string, over: { branch?: string | null; launches?: Array<{ kind: string }>; value?: string | null; kind?: string } = {}) =>
  JSON.stringify({
    eventId: `e-${subject}-${at}`, causeId: `c-${subject}-${at}`, threadId: `t-${subject}`, subject, kind: over.kind ?? 'rule.close-claimed', source: 'automation', at, durationMs: 0,
    inputs: { digest: 'd', thread: { branch: over.branch ?? null }, automation: [], launches: over.launches ?? [] },
    output: { key: null, value: over.value ?? null, messageId: null },
    outcome: 'recorded',
  })

const JOURNAL = [
  // #3244: a cleanup/records thread with no launch record, the incident this story fixes.
  event('story:docketship/docketship#3244', '2026-11-13T00:07:17.000Z', { branch: 'cleanup/records' }),
  // A build thread with a start launch record.
  event('story:docketship/docketship#3100', '2026-11-12T10:00:00.000Z', { branch: 'story/3100-x', launches: [{ kind: 'start' }] }),
  // No launch record, on the story's own branch.
  event('story:docketship/docketship#3101', '2026-11-12T11:00:00.000Z', { branch: 'story/E1-3101-x' }),
  // A cleanup launch record (#1947 kinds) is a non-claimant whatever the branch.
  event('story:docketship/docketship#3102', '2026-11-12T12:00:00.000Z', { branch: 'story/3102-x', launches: [{ kind: 'cleanup' }] }),
  // Older than the 14-day window.
  event('story:docketship/docketship#10', '2026-10-01T00:00:00.000Z', { branch: 'cleanup/records' }),
  // The rule skipped this one (a reason string), so nothing closed.
  event('story:docketship/docketship#3103', '2026-11-12T13:00:00.000Z', { branch: 'cleanup/x', value: 'open PR #1 names the story' }),
  // Not a close-claimed event.
  event('story:docketship/docketship#3104', '2026-11-12T13:00:00.000Z', { kind: 'rule.nudge' }),
  'not json',
  '',
].join('\n')

function rig(over: Partial<CloseClaimedAuditIo> = {}) {
  const out: string[] = []
  const err: string[] = []
  const io: CloseClaimedAuditIo = { out: (t) => out.push(t), err: (t) => err.push(t), readJournal: () => JOURNAL, now: () => NOW, ...over }
  return { io, out, err }
}

describe('close-claimed-audit (#3248)', () => {
  it('lists each close in the 14-day window with its thread branch and launch record, then the two counts', async () => {
    const r = rig()
    expect(await closeClaimedAuditMain(['--journal', 'j.jsonl'], r.io)).toBe(0)
    expect(r.out).toHaveLength(5)
    expect(r.out[0]).toContain('#3100')
    expect(r.out[0]).toContain('claimant')
    expect(r.out[1]).toContain('#3101')
    expect(r.out[1]).toContain('launch record none')
    expect(r.out[1]).toMatch(/\tclaimant$/)
    expect(r.out[2]).toMatch(/#3102.*launch record cleanup.*NON-CLAIMANT$/)
    expect(r.out[3]).toMatch(/#3244.*branch cleanup\/records.*launch record none.*NON-CLAIMANT$/)
    expect(r.out[4]).toBe('2 closed by a non-claimant, 2 by a claimant')
  })

  it('--days narrows the window', async () => {
    const r = rig()
    await closeClaimedAuditMain(['--journal', 'j.jsonl', '--days', '1'], r.io)
    expect(r.out).toHaveLength(3)
    expect(r.out[0]).toContain('#3102')
    expect(r.out[1]).toContain('#3244')
    expect(r.out[2]).toBe('2 closed by a non-claimant, 0 by a claimant')
  })

  it('reads the hub journal when no --journal file is given', async () => {
    const urls: string[] = []
    const r = rig({
      hub: { url: 'http://hub.test/', token: 'x' },
      fetch: (async (url: string | URL | Request) => { urls.push(String(url)); return new Response(JOURNAL) }) as typeof fetch,
    })
    expect(await closeClaimedAuditMain([], r.io)).toBe(0)
    expect(urls).toHaveLength(1)
    expect(urls[0]).toContain('http://hub.test/api/journal?rule=close-claimed&format=jsonl&since=2026-10-30T12%3A00%3A00.000Z')
    expect(r.out.at(-1)).toBe('2 closed by a non-claimant, 2 by a claimant')
  })

  it('exits 1 naming the cause when the hub does not answer ok, and 2 on bad usage', async () => {
    const down = rig({ hub: { url: 'http://hub.test', token: 'x' }, fetch: (async () => new Response('no', { status: 401 })) as typeof fetch })
    expect(await closeClaimedAuditMain([], down.io)).toBe(1)
    expect(down.err[0]).toContain('answered 401')
    const bad = rig()
    expect(await closeClaimedAuditMain(['--days', '0'], bad.io)).toBe(2)
  })
})
