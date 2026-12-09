// docketship#3461: `docketship brief unbound` lists the needs-you cards whose recommended brief option sends text while the row offers a picker verb, and prints "N unbound".
import { describe, expect, it } from 'vitest'
import { runBriefUnbound, type UnboundIo } from '../../src/cli/commands/brief-unbound-cli.js'

const card = (key: string, options: { questions?: unknown; prose?: string }, actions: string[], decisionOptions: Array<{ op: string }> = []) => ({
  repo: 'o/r', key,
  presentation: { actions: actions.map((op) => ({ op })), decision: { options: decisionOptions, ...(options.questions === undefined ? {} : { questions: options.questions }), brief: { what: 'w', why: '', evidence: '', recommendation: '', options: options.prose ?? '' } } },
})
const structured = (label: string, op?: string) => [{ question: 'q?', header: 'h', multiSelect: false, options: [{ label: `${label} (Recommended)`, description: 'd', ...(op === undefined ? {} : { op }) }, { label: 'Other', description: 'd' }] }]

function run(rows: unknown[]) {
  const out: string[] = []
  const err: string[] = []
  const io: UnboundIo = { out: (t) => void out.push(t), err: (t) => void err.push(t), hub: { url: 'https://hub.test', token: 'tkn' }, fetch: (async () => new Response(JSON.stringify({ data: rows }))) as unknown as typeof fetch }
  return { io, out, err }
}

describe('brief unbound', () => {
  it('lists a card whose recommended option has no op and names no verb, while the row offers mark-reviewed', async () => {
    const t = run([
      card('pr:o/r#1', { questions: structured('Looks fine') }, ['mark-reviewed']),
      card('pr:o/r#2', { questions: structured('Ready', 'mark-reviewed') }, ['mark-reviewed']),
      card('pr:o/r#3', { prose: '- Mark reviewed (Recommended): records it. - Needs a fix: Claude fixes.' }, ['mark-reviewed']),
      card('pr:o/r#4', { questions: structured('Looks fine') }, ['discuss']),
      card('pr:o/r#5', { prose: '- Looks fine (Recommended): ok. - Hold: wait.' }, ['answer-with-text'], [{ op: 'merge' }]),
    ])
    expect(await runBriefUnbound([], t.io)).toBe(0)
    expect(t.out.join('')).toBe('pr:o/r#1: "Looks fine" sends text; the row offers mark-reviewed\npr:o/r#5: "Looks fine" sends text; the row offers merge\n2 unbound\n')
  })
  it('exits 1 naming the hub when it cannot be read', async () => {
    const t = run([])
    t.io.fetch = (async () => new Response('no', { status: 503 })) as unknown as typeof fetch
    expect(await runBriefUnbound([], t.io)).toBe(1)
    expect(t.err.join('')).toContain('https://hub.test')
  })
})
