// docketship#2759: `docketship design judge <dir>` writes one JSON report per screenshot. No test spawns a process: the judge is injected.
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { designMain, type DesignIo } from '../../src/cli/commands/design-cli.ts'
import { PERSONAS, type Persona, type Verdict } from '../../src/core/design-judge.ts'
import { createCommandJudge, defaultJudgeCommand } from '../../src/adapters/design-judge.ts'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64')
const region = { x: 0, y: 0, width: 1, height: 0.1 }

let dir: string
let out: string[]
let err: string[]
const io: DesignIo = { out: (line) => out.push(line), err: (line) => err.push(line) }

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'design-judge-'))
  out = []
  err = []
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const fixedJudge = (score: number) => async (persona: Persona, imagePath: string): Promise<Verdict> => ({ score, findings: [{ region, note: `${persona.id} on ${imagePath.split('/').pop()}` }] })

describe('designMain judge', () => {
  it('writes one report per PNG with five persona scores and region findings', async () => {
    writeFileSync(join(dir, 'picker-empty-390x844.png'), PNG)
    writeFileSync(join(dir, 'picker-busy-1440x900.png'), PNG)
    writeFileSync(join(dir, 'notes.txt'), 'not a screenshot')
    expect(await designMain(['judge', dir], io, { judge: fixedJudge(7) })).toBe(0)
    expect(readdirSync(dir).sort()).toEqual(['notes.txt', 'picker-busy-1440x900.judge.json', 'picker-busy-1440x900.png', 'picker-empty-390x844.judge.json', 'picker-empty-390x844.png'])
    const report = JSON.parse(readFileSync(join(dir, 'picker-empty-390x844.judge.json'), 'utf8'))
    expect(report.screenshot).toBe('picker-empty-390x844.png')
    expect(report.mean).toBe(7)
    expect(report.personas.map((p: { id: string }) => p.id)).toEqual(PERSONAS.map((p) => p.id))
    expect(report.personas[0]).toMatchObject({ score: 7, findings: [{ region, note: 'james-phone on picker-empty-390x844.png' }] })
    expect(out.join('\n')).toContain('picker-empty-390x844.png')
  })

  it('hands the judge the absolute path of each screenshot', async () => {
    writeFileSync(join(dir, 'a.png'), PNG)
    const paths: string[] = []
    await designMain(['judge', dir], io, { judge: async (_p, imagePath) => { paths.push(imagePath); return { score: 5, findings: [{ region, note: 'n' }] } } })
    expect(paths).toEqual(Array(5).fill(join(dir, 'a.png')))
  })

  it('removes the old report of a screenshot whose persona reply fails, writes none, judges the rest, and exits 1', async () => {
    writeFileSync(join(dir, 'bad.png'), PNG)
    writeFileSync(join(dir, 'bad.judge.json'), '{"stale":true}')
    writeFileSync(join(dir, 'good.png'), PNG)
    const judge = async (persona: Persona, imagePath: string): Promise<Verdict> => {
      if (imagePath.endsWith('bad.png') && persona.id === 'visual-designer') throw new Error('reply was not JSON')
      return fixedJudge(8)(persona, imagePath)
    }
    expect(await designMain(['judge', dir], io, { judge })).toBe(1)
    expect(readdirSync(dir).sort()).toEqual(['bad.png', 'good.judge.json', 'good.png'])
    expect(err.join('\n')).toContain('bad.png')
    expect(err.join('\n')).toContain('visual-designer')
  })

  it('exits 2 with usage when no directory is given, and when the directory holds no PNG', async () => {
    expect(await designMain(['judge'], io, { judge: fixedJudge(5) })).toBe(2)
    expect(await designMain(['judge', dir], io, { judge: fixedJudge(5) })).toBe(2)
    expect(err.join('\n')).toContain('usage: design judge <dir>')
    expect(err.join('\n')).toContain('no PNG')
  })
})

describe('createCommandJudge', () => {
  const run = (stdout: string) => {
    const calls: Array<{ file: string; args: readonly string[]; input: string; timeoutMs: number }> = []
    const judge = createCommandJudge(['claude', '-p'], 5_000, async (file, args, opts) => { calls.push({ file, args, ...opts }); return { stdout } })
    return { calls, judge }
  }

  it('sends the persona brief on stdin and reads the verdict from stdout', async () => {
    const { calls, judge } = run(JSON.stringify({ score: 4, findings: [{ region, note: 'low contrast' }] }))
    expect(await judge(PERSONAS[3]!, '/shots/a.png')).toEqual({ score: 4, findings: [{ region, note: 'low contrast' }] })
    expect(calls[0]).toMatchObject({ file: 'claude', args: ['-p'], timeoutMs: 5_000 })
    expect(calls[0]?.input).toContain('/shots/a.png')
    expect(calls[0]?.input).toContain(PERSONAS[3]!.name)
  })

  it('rejects a reply it cannot read', async () => {
    await expect(run('fine').judge(PERSONAS[0]!, '/shots/a.png')).rejects.toThrow()
  })

  it('the default command lets Claude read the screenshot directory only', () => {
    const [file, ...args] = defaultJudgeCommand('/shots')
    expect(file).toBe('claude')
    expect(args).toEqual(expect.arrayContaining(['-p', '--allowedTools', 'Read', '--add-dir', '/shots']))
  })
})
