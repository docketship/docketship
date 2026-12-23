// reqts/needs-card-visual-audit.md: `card-audit grade` over a fixture run directory, with a fake vision client.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runCardAuditGrade } from '../../src/cli/commands/card-audit-cli.js'

const dom = (rowKey: string, bucket: string, headline: string): unknown => ({
  viewport: { w: 390 }, rowKey, bucket,
  elements: [
    { text: headline, role: 'headline', box: { x: 10, y: 0, w: 300, h: 24 }, fontSize: 20, fontWeight: 700, color: 'rgb(0,0,0)' },
    { text: 'Ship', role: 'button', box: { x: 10, y: 100, w: 100, h: 30 }, fontSize: 14, fontWeight: 400, color: 'rgb(0,0,0)', recommended: true },
  ],
})

function fixtureRun(): string {
  const root = mkdtempSync(join(tmpdir(), 'card-audit-'))
  const run = join(root, '2026-12-22T10-00-00Z')
  for (const [slug, bucket] of [['one', 'quick'], ['two', 'hands-on']] as const) {
    const dir = join(run, 'cards', slug)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '390.png'), Buffer.from(`png-${slug}`))
    writeFileSync(join(dir, 'dom-390.json'), JSON.stringify(dom(`acme/widgets#${slug}`, bucket, `Ship ${slug}?`)))
    writeFileSync(join(dir, 'row.json'), JSON.stringify({ key: `acme/widgets#${slug}`, kind: 'story', title: slug }))
    writeFileSync(join(dir, 'card.txt'), `card ${slug}\n`)
  }
  return run
}

const collect = (): { out: string[]; err: string[]; io: { out(t: string): void; err(t: string): void } } => {
  const out: string[] = []
  const err: string[] = []
  return { out, err, io: { out: (t) => void out.push(t), err: (t) => void err.push(t) } }
}

describe('card-audit grade', () => {
  it('writes report.json with per-rubric totals for two cards, and a self-contained report.html', async () => {
    const run = fixtureRun()
    writeFileSync(join(run, 'run.json'), JSON.stringify({ bundle: 'local:/srv/dist/page' }))
    const c = collect()
    expect(await runCardAuditGrade([run], c.io)).toBe(0)
    const report = JSON.parse(readFileSync(join(run, 'report.json'), 'utf8')) as { cards: unknown[]; totals: Record<string, { pass: number; fail: number; na: number }> }
    expect(report.cards).toHaveLength(2)
    expect(report.totals.V5).toEqual({ pass: 2, fail: 0, na: 0 })
    expect(report.totals['V6']?.fail).toBe(2)
    expect(report.totals.V7).toEqual({ pass: 0, fail: 0, na: 2 })
    expect(readFileSync(join(run, 'report.html'), 'utf8')).toContain('data:image/png;base64,')
    expect(readFileSync(join(run, 'report.html'), 'utf8')).toContain('Page bundle: local:/srv/dist/page.')
    expect(c.out.join('')).toContain(`report: ${join(run, 'report.html')}`)
  })

  it('calls the vision client once per card, caches by screenshot and row, and counts a malformed reply as n/a', async () => {
    const run = fixtureRun()
    const calls: string[] = []
    const reply = '{"V4":{"pass":true,"reason":"big"},"V5":{"pass":true,"reason":"ok"},"V7":{"pass":false,"reason":"implied"},"worstLine":"w","rewrite":"r"}'
    const vision = async ({ cardText }: { cardText: string }): Promise<string> => {
      calls.push(cardText)
      return cardText.includes('two') ? 'sorry, no JSON' : reply
    }
    expect(await runCardAuditGrade([run, '--vision'], { ...collect().io, vision })).toBe(0)
    // card two's reply never parses, so it is asked twice.
    expect(calls).toHaveLength(3)
    const first = JSON.parse(readFileSync(join(run, 'report.json'), 'utf8')) as { totals: Record<string, { fail: number; na: number }> }
    expect(first.totals.V7).toMatchObject({ fail: 1, na: 1 })
    expect(readdirSync(join(run, '..', 'vision-cache'))).toHaveLength(1)
    expect(await runCardAuditGrade([run, '--vision'], { ...collect().io, vision })).toBe(0)
    expect(calls).toHaveLength(5)
  })

  it('asks again once, for JSON only, when the first reply does not parse', async () => {
    const run = fixtureRun()
    const asked: Array<boolean | undefined> = []
    const good = '{"V4":{"pass":true,"reason":"big"},"V5":{"pass":true,"reason":"ok"},"V7":{"pass":true,"reason":"ok"}}'
    const vision = async ({ jsonOnly }: { jsonOnly?: boolean }): Promise<string> => {
      asked.push(jsonOnly)
      return jsonOnly === true ? good : 'Sure, here is my assessment of the card.'
    }
    expect(await runCardAuditGrade([run, '--vision'], { ...collect().io, vision })).toBe(0)
    expect(asked).toEqual([undefined, true, undefined, true])
    const report = JSON.parse(readFileSync(join(run, 'report.json'), 'utf8')) as { totals: Record<string, { pass: number; na: number }> }
    expect(report.totals['V7']).toMatchObject({ pass: 2, na: 0 })
  })

  it('exits 2 without a run directory', async () => {
    const c = collect()
    expect(await runCardAuditGrade([], c.io)).toBe(2)
  })
})
