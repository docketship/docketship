// docketship#2758: `docketship design render --out <dir>` writes one PNG per planned shot. No test opens a browser: the renderer is injected.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { designMain, type DesignIo } from '../../src/cli/commands/design-cli.ts'
import { RenderSetupError, type Shot } from '../../src/core/design-scenes.ts'

const FIXTURES = join(import.meta.dirname, '../fixtures/design')
let dir: string
let out: string[]
let err: string[]
const io: DesignIo = { out: (line) => out.push(line), err: (line) => err.push(line) }

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'design-render-'))
  out = []
  err = []
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const bytes = (shot: Shot): Uint8Array => new TextEncoder().encode(`png:${shot.file}`)
const renderer = (failOn: string[] = []) => {
  const shot: Shot[] = []
  let closed = 0
  return {
    shot,
    closed: () => closed,
    open: async () => ({
      shoot: async (s: Shot) => {
        shot.push(s)
        if (failOn.includes(s.file)) throw new Error('page.goto: net::ERR_FAILED')
        return bytes(s)
      },
      close: async () => void (closed += 1),
    }),
  }
}
const deps = (r: ReturnType<typeof renderer>, fixturesDir = FIXTURES) => ({ render: { fixturesDir, openRenderer: r.open } })

describe('designMain render', () => {
  it('writes one PNG per shot of the fixture set and prints each path', async () => {
    const r = renderer()
    const target = join(dir, 'shots')
    expect(await designMain(['render', '--out', target], io, deps(r))).toBe(0)
    expect(readdirSync(target).sort()).toEqual([
      'frame-busy-live-1280x800.png', 'frame-busy-stale-1280x800.png', 'frame-empty-live-1280x800.png', 'frame-empty-stale-1280x800.png', 'frame-layout-alert-1280x800.png', 'frame-layout-busy-1280x800.png', 'frame-layout-calm-1280x800.png', 'frame-live-1280x800.png', 'frame-stale-1280x800.png',
      'picker-busy-1440x900.png', 'picker-busy-390x844.png', 'picker-empty-1440x900.png', 'picker-empty-390x844.png',
      'picker-error-1440x900.png', 'picker-error-390x844.png', 'picker-health-down-1440x900.png', 'picker-health-down-390x844.png', 'picker-loading-1440x900.png', 'picker-loading-390x844.png', 'picker-reordered-1440x900.png', 'picker-reordered-390x844.png', 'picker-typical-1440x900.png', 'picker-typical-390x844.png',
    ])
    expect(readFileSync(join(target, 'picker-typical-390x844.png'), 'utf8')).toBe('png:picker-typical-390x844.png')
    expect(out).toContain(join(target, 'picker-typical-390x844.png'))
    expect(out).toHaveLength(23)
    expect(r.closed()).toBe(1)
  })

  it('--only renders the shots whose file name starts with the name, and leaves other files in the directory', async () => {
    const r = renderer()
    writeFileSync(join(dir, 'notes.txt'), 'keep')
    expect(await designMain(['render', '--out', dir, '--only', 'picker-empty'], io, deps(r))).toBe(0)
    expect(readdirSync(dir).sort()).toEqual(['notes.txt', 'picker-empty-1440x900.png', 'picker-empty-390x844.png'])
  })

  it('--only frame-layout writes the three mockups at 1280x800 and prints their three paths', async () => {
    const r = renderer()
    expect(await designMain(['render', '--out', dir, '--only', 'frame-layout'], io, deps(r))).toBe(0)
    expect(out).toEqual(['frame-layout-alert-1280x800.png', 'frame-layout-busy-1280x800.png', 'frame-layout-calm-1280x800.png'].map((name) => join(dir, name)))
    expect(r.shot.map((s) => [s.width, s.height])).toEqual([[1280, 800], [1280, 800], [1280, 800]])
    expect(err).toEqual([])
  })

  it('exits 2 with the usage line for a missing --out, an unknown flag or an --only that matches nothing', async () => {
    const r = renderer()
    expect(await designMain(['render'], io, deps(r))).toBe(2)
    expect(await designMain(['render', '--out', dir, '--bogus'], io, deps(r))).toBe(2)
    expect(await designMain(['render', '--out', dir, '--only', 'nothing'], io, deps(r))).toBe(2)
    expect(err[0]).toContain('usage: design render --out <dir>')
    expect(err[2]).toContain('no shot starts with "nothing"')
    expect(r.shot).toHaveLength(0)
  })

  it('writes the other shots, names the failed one on stderr and exits 1 when one shot throws', async () => {
    const r = renderer(['picker-busy-390x844.png'])
    expect(await designMain(['render', '--out', dir], io, deps(r))).toBe(1)
    expect(existsSync(join(dir, 'picker-busy-390x844.png'))).toBe(false)
    expect(existsSync(join(dir, 'picker-busy-1440x900.png'))).toBe(true)
    expect(err.join('\n')).toContain('design render: picker-busy-390x844.png failed: page.goto: net::ERR_FAILED')
    expect(r.closed()).toBe(1)
  })

  it('an older PNG of a shot that fails is deleted, so a stale picture never reads as current', async () => {
    writeFileSync(join(dir, 'picker-busy-390x844.png'), 'old')
    expect(await designMain(['render', '--out', dir], io, deps(renderer(['picker-busy-390x844.png'])))).toBe(1)
    expect(existsSync(join(dir, 'picker-busy-390x844.png'))).toBe(false)
  })

  it('maps a setup failure to its exit code and writes no file', async () => {
    const open = async () => { throw new RenderSetupError('dist/page/page.js is missing: run pnpm build', 2) }
    expect(await designMain(['render', '--out', dir], io, { render: { fixturesDir: FIXTURES, openRenderer: open } })).toBe(2)
    expect(err.join('\n')).toContain('dist/page/page.js is missing: run pnpm build')
    expect(readdirSync(dir)).toEqual([])
  })

  it('exits 2 naming the file when a fixture is not a scene', async () => {
    const bad = join(dir, 'fixtures')
    mkdirSync(bad)
    writeFileSync(join(bad, 'picker-bad.json'), '{"kind":"picker"}')
    expect(await designMain(['render', '--out', join(dir, 'o')], io, deps(renderer(), bad))).toBe(2)
    expect(err.join('\n')).toContain('picker-bad')
  })

  it('exits 2 when the fixtures directory holds no scene', async () => {
    const empty = join(dir, 'empty')
    mkdirSync(empty)
    expect(await designMain(['render', '--out', join(dir, 'o')], io, deps(renderer(), empty))).toBe(2)
    expect(err.join('\n')).toContain('no scene')
  })
})
