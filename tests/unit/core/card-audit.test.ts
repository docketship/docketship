// reqts/needs-card-visual-audit.md: V9 and the grading of a snapshot run.
import { describe, expect, it } from 'vitest'
import { cardVisualProblems } from '../../../src/core/card-visual.js'
import { buildReport, parseVisionReply, reportHtml, threadTargetProblems, worstFirst, type SnapshotDom } from '../../../src/core/card-audit.js'

const el = (role: SnapshotDom['elements'][number]['role'], text: string, y: number, extra: Partial<SnapshotDom['elements'][number]> = {}): SnapshotDom['elements'][number] => ({
  role, text, box: { x: 10, y, w: 300, h: 20 }, fontSize: role === 'headline' ? 20 : 14, fontWeight: role === 'headline' ? 700 : 400, color: 'rgb(0, 0, 0)', ...extra,
})

const dom = (rowKey: string, elements: SnapshotDom['elements'], bucket = 'now'): SnapshotDom => ({ viewport: { w: 390 }, rowKey, bucket, elements })

const ROW = { key: 'acme/widgets#12', number: 12, title: 'Rotate the staging DNS record' }

const runCard = (rowKey: string, named: boolean): SnapshotDom => dom(rowKey, [
  el('headline', 'Did the DNS change apply?', 0),
  el('header', 'Run this', 40),
  el('body', named ? 'Output goes back to #12 Rotate the staging DNS record' : 'Output goes back to the thread', 60),
  el('run-block', 'cd /srv/infra\npulumi up', 100),
  el('recommendation', 'Claude recommends running it', 160),
  el('button', 'Send output', 200, { recommended: true }),
])

describe('V9: a terminal step sends its output to the right thread', () => {
  it('passes a card that names its issue and was rendered for the row', () => {
    expect(threadTargetProblems(runCard(ROW.key, true), ROW)).toEqual([])
  })

  it('fails a card that does not name its issue', () => {
    const problems = threadTargetProblems(runCard(ROW.key, false), ROW)
    expect(problems).toEqual(['the card does not name issue #12', 'the card does not show the title "Rotate the staging DNS record"'])
  })

  it('fails a card whose send target is another row', () => {
    expect(threadTargetProblems(runCard('acme/widgets#99', true), ROW)).toEqual(['the card was rendered for acme/widgets#99, not the row acme/widgets#12'])
  })

  it('reads the number from a crumb element, not only from body text', () => {
    const card = dom(ROW.key, [
      el('other', 'acme/widgets · #12', 0),
      el('headline', 'Did the DNS change apply?', 20),
      el('header', 'Run this', 60),
      el('body', 'Rotate the staging DNS record', 80),
      el('run-block', 'cd /srv/infra\npulumi up', 100),
      el('button', 'Send output', 200, { recommended: true }),
    ])
    expect(threadTargetProblems(card, ROW)).toEqual([])
  })

  it('does not apply to a card with no Run block or Send output box', () => {
    expect(threadTargetProblems(dom(ROW.key, [el('headline', 'Merge it?', 0), el('button', 'Merge', 40)]), ROW)).toBeNull()
  })
})

describe('buildReport', () => {
  const clean = dom('acme/widgets#1', [el('header', 'Why', 30), el('headline', 'Ship it?', 0), el('body', 'Tests pass.', 50), el('recommendation', 'Ship', 80), el('button', 'Ship', 100, { recommended: true })], 'quick')
  it('counts a clean card and a failing card per rubric id, and lists Hands-on first', () => {
    const bad = dom('acme/widgets#12', [el('headline', 'x', 0), el('run-block', 'cd infra', 40), el('button', 'Send output', 80)], 'hands-on')
    const report = buildReport('run-1', [
      { slug: 'a', screenshot: 'cards/a/390.png', screenshotBase64: null, doms: [clean], row: { key: 'acme/widgets#1', number: 1, title: 'x' } },
      { slug: 'b', screenshot: 'cards/b/390.png', screenshotBase64: 'AAAA', doms: [bad], row: ROW },
    ])
    expect(report.totals.V8).toEqual({ pass: 0, fail: 1, na: 1 })
    expect(report.totals.V6.fail).toBe(1)
    expect(report.totals.V9.fail).toBe(1)
    expect(report.cards.find((c) => c.slug === 'b')?.results.find((r) => r.id === 'V8')?.details[0]).toContain('cd infra')
    expect(worstFirst(report.cards).map((c) => c.slug)).toEqual(['b', 'a'])
    const html = reportHtml(report)
    expect(html).toContain('data:image/png;base64,AAAA')
    expect(html).not.toMatch(/https?:\/\//)
  })

  it('takes the vision verdict for V4, V5 and V7, and counts a malformed reply as n/a', () => {
    const ok = parseVisionReply('```json\n{"V4":{"pass":false,"reason":"flat"},"V5":{"pass":true,"reason":"ok"},"V7":{"pass":true,"reason":"ok"},"worstLine":"a","rewrite":"b"}\n```')
    const report = buildReport('r', [
      { slug: 'a', screenshot: 's', screenshotBase64: null, doms: [clean], row: null, vision: ok },
      { slug: 'b', screenshot: 's', screenshotBase64: null, doms: [clean], row: null, vision: parseVisionReply('not json') },
    ])
    const [a, b] = report.cards
    expect(a?.results.find((r) => r.id === 'V4')?.status).toBe('fail')
    expect(a?.rewrite).toBe('b')
    expect(b?.results.find((r) => r.id === 'V7')).toEqual({ id: 'V7', status: 'n/a', details: ['vision: the reply held no JSON object'] })
  })
})

describe('V3 with crumb elements', () => {
  const crumb = el('other', 'acme/widgets staging DNS record rotation story #12', 0)
  it('does not compare a crumb with the headline', () => {
    const card = dom(ROW.key, [crumb, el('headline', 'Did the staging DNS record rotation story apply here?', 20), el('header', 'Why', 50), el('body', 'Prod waits on it.', 70)])
    expect(cardVisualProblems(card).filter((p) => p.id === 'V3')).toEqual([])
  })

  it('still fails a headline that repeats the title shown as a body line', () => {
    const card = dom(ROW.key, [crumb, el('headline', 'Rotate the staging DNS record for the widgets service', 20), el('header', 'Story', 50), el('body', 'Rotate the staging DNS record for the widgets service', 70)])
    expect(cardVisualProblems(card).filter((p) => p.id === 'V3')).toHaveLength(1)
  })
})

describe('parseVisionReply', () => {
  const body = '{"V4":{"pass":true,"reason":"big"},"V5":{"pass":true,"reason":"ok"},"V7":{"pass":false,"reason":"implied"},"worstLine":"w","rewrite":"r"}'
  it('reads a reply wrapped in a json fence', () => {
    expect(parseVisionReply(`\`\`\`json\n${body}\n\`\`\``)).toMatchObject({ ok: true, reply: { worstLine: 'w' } })
  })

  it('reads a reply with prose, including a brace, before the JSON', () => {
    expect(parseVisionReply(`Here is my grade for this card {as asked}:\n${body}\nHope that helps.`)).toMatchObject({ ok: true, reply: { rewrite: 'r' } })
  })

  it('reads a reply whose string values hold braces', () => {
    const tricky = body.replace('"w"', '"a {quoted} line"')
    expect(parseVisionReply(`Result: ${tricky}`)).toMatchObject({ ok: true, reply: { worstLine: 'a {quoted} line' } })
  })

  it('takes a missing worstLine and rewrite as empty strings', () => {
    const lean = '{"V4":{"pass":true,"reason":"a"},"V5":{"pass":true,"reason":"b"},"V7":{"pass":true,"reason":"c"}}'
    expect(parseVisionReply(lean)).toMatchObject({ ok: true, reply: { worstLine: '', rewrite: '' } })
  })

  it('reports a reply with no JSON', () => {
    expect(parseVisionReply('I cannot grade this.')).toEqual({ ok: false, reason: 'the reply held no JSON object' })
  })
})
