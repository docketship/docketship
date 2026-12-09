// docketship#2759: `docketship design judge <dir>` through the real CLI entry. The configured judge command is a node script that prints a fixed verdict, so no model runs.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { main } from '../../src/cli.js'
import { testConfig } from '../helpers/config.js'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64')

let dir: string
let stdout: string[]
let stderr: string[]
let priorExitCode: typeof process.exitCode

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'design-judge-cli-'))
  stdout = []
  stderr = []
  priorExitCode = process.exitCode
  process.exitCode = undefined
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => void stdout.push(String(line)))
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => void stderr.push(String(line)))
})

afterEach(() => {
  vi.restoreAllMocks()
  process.exitCode = priorExitCode
  rmSync(dir, { recursive: true, force: true })
})

describe('docketship design judge', () => {
  it('writes a report per screenshot using the command the config names', async () => {
    const shots = join(dir, 'shots')
    const fake = join(dir, 'fake-judge.mjs')
    const configPath = join(dir, 'config.json')
    writeFileSync(fake, `process.stdin.resume(); process.stdin.on('end', () => console.log(JSON.stringify({ score: 6, findings: [{ region: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 }, note: 'The header is cramped.' }] })))\n`)
    writeFileSync(configPath, JSON.stringify({ ...testConfig(), designJudge: { command: [process.execPath, fake], timeoutMs: 20_000 } }))
    mkdirSync(shots)
    writeFileSync(join(shots, 'picker-typical-390x844.png'), PNG)

    await main(['design', 'judge', shots, '--config', configPath])

    expect(process.exitCode ?? 0).toBe(0)
    expect(readdirSync(shots).sort()).toEqual(['picker-typical-390x844.judge.json', 'picker-typical-390x844.png'])
    const report = JSON.parse(readFileSync(join(shots, 'picker-typical-390x844.judge.json'), 'utf8'))
    expect(report.mean).toBe(6)
    expect(report.personas).toHaveLength(5)
    expect(report.personas[4]).toMatchObject({ id: 'visual-designer', score: 6, findings: [{ note: 'The header is cramped.' }] })
  })

  it('prints usage and exits 2 without a directory', async () => {
    await main(['design', 'judge'])
    expect(process.exitCode).toBe(2)
    expect(stderr.join('\n')).toContain('usage: design judge <dir>')
  })
})
