// docketship#2759: the judge panel's pure half. Five named personas, a prompt per persona and screenshot, and a strict reading of each reply.
import { describe, expect, it } from 'vitest'
import { PERSONAS, buildReport, judgePrompt, parseVerdict } from '../../../src/core/design-judge.ts'

const reply = (score: unknown, findings: unknown): string => JSON.stringify({ score, findings })
const finding = { region: { x: 0.1, y: 0.2, width: 0.5, height: 0.25 }, note: 'The status chip is 9 px tall.' }

describe('PERSONAS', () => {
  it('names the five judges the story lists, each with its own need', () => {
    expect(PERSONAS.map((p) => p.id)).toEqual(['james-phone', 'wall-display', 'new-t3-user', 'accessibility-reviewer', 'visual-designer'])
    expect(new Set(PERSONAS.map((p) => p.need)).size).toBe(5)
  })
})

describe('persona interface rules (docketship#5416)', () => {
  it.each([3, 4, 6, 7, 8, 12])('rule %i belongs to exactly one persona', (id) => {
    expect(PERSONAS.filter((p) => p.rules.some((r) => r.id === id))).toHaveLength(1)
  })

  it('gives each persona the rules the story lists', () => {
    const ids = (persona: string) => PERSONAS.find((p) => p.id === persona)?.rules.map((r) => r.id)
    expect(ids('james-phone')).toEqual([6])
    expect(ids('wall-display')).toEqual([12])
    expect(ids('new-t3-user')).toEqual([7, 8])
    expect(ids('visual-designer')).toEqual([3, 4])
    expect(ids('accessibility-reviewer')).toEqual([])
  })

  it('puts one line per rule in a ruled persona\'s prompt', () => {
    for (const persona of PERSONAS.filter((p) => p.rules.length > 0)) {
      const prompt = judgePrompt(persona, '/shots/a.png')
      expect(prompt).toContain('Also judge these interface rules.')
      for (const rule of persona.rules) expect(prompt).toContain(`Rule ${rule.id}, ${rule.name}: ${rule.check}`)
    }
  })

  it('leaves the accessibility reviewer\'s prompt without interface rules', () => {
    const persona = PERSONAS.find((p) => p.id === 'accessibility-reviewer')!
    expect(judgePrompt(persona, '/shots/a.png')).not.toMatch(/interface rules/i)
  })
})

describe('judgePrompt', () => {
  it('gives the persona, its need, the screenshot path and the reply shape', () => {
    const prompt = judgePrompt(PERSONAS[1]!, '/shots/frame-wall.png')
    expect(prompt).toContain(PERSONAS[1]!.name)
    expect(prompt).toContain(PERSONAS[1]!.need)
    expect(prompt).toContain('/shots/frame-wall.png')
    expect(prompt).toContain('"score"')
    expect(prompt).toContain('"region"')
  })
})

describe('parseVerdict', () => {
  it('reads a score from 1 to 10 and findings tied to a region', () => {
    expect(parseVerdict(reply(6, [finding]))).toEqual({ score: 6, findings: [finding] })
  })

  it('reads JSON inside a code fence', () => {
    expect(parseVerdict('```json\n' + reply(7, [finding]) + '\n```').score).toBe(7)
  })

  it.each([
    ['a score of 0', reply(0, [finding])],
    ['a score of 11', reply(11, [finding])],
    ['a fractional score', reply(6.5, [finding])],
    ['a string score', reply('6', [finding])],
    ['no findings', reply(6, [])],
    ['a finding with no region', reply(6, [{ note: 'too small' }])],
    ['a region off the screen', reply(6, [{ region: { x: 0.8, y: 0, width: 0.5, height: 0.1 }, note: 'n' }])],
    ['a finding with an empty note', reply(6, [{ region: finding.region, note: ' ' }])],
    ['text that is not JSON', 'looks fine to me'],
  ])('throws on %s', (_name, raw) => {
    expect(() => parseVerdict(raw)).toThrow()
  })
})

describe('buildReport', () => {
  it('lists each persona with its score and findings and the mean score', () => {
    const results = PERSONAS.map((persona, i) => ({ persona, verdict: { score: i + 5, findings: [finding] } }))
    const report = buildReport('picker-typical-390x844.png', results)
    expect(report.screenshot).toBe('picker-typical-390x844.png')
    expect(report.mean).toBe(7)
    expect(report.personas).toHaveLength(5)
    expect(report.personas[0]).toEqual({ id: 'james-phone', name: PERSONAS[0]!.name, score: 5, findings: [finding] })
  })
})
