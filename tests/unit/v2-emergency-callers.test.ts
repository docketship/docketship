// docketship#5468 (interface Rule 3): the full-width EmergencyBand is reserved for the listed system outages. This scans the page sources for every caller.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { EMERGENCY_KINDS } from '../../src/page/v2/frame.js'

const PAGE = join(import.meta.dirname, '../../src/page')
const sources = (dir: string): Array<{ path: string; text: string }> =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name)
    if (e.isDirectory()) return sources(path)
    return /\.tsx?$/.test(e.name) ? [{ path: path.slice(PAGE.length + 1), text: readFileSync(path, 'utf8') }] : []
  })
const all = sources(PAGE)

describe('EmergencyBand callers', () => {
  it('renders the band in one place, the frame', () => {
    expect(all.filter((s) => /<EmergencyBand\b/.test(s.text)).map((s) => s.path)).toEqual(['v2/frame.tsx'])
  })

  it('lets only Home and Rows hand the frame emergencies', () => {
    expect(all.filter((s) => /\bemergencies=\{/.test(s.text)).map((s) => s.path).sort()).toEqual(['v2/home-v2.tsx', 'v2/rows-v2.tsx'])
  })

  it('tags a toast or band item only with a listed emergency kind', () => {
    const used = all.flatMap((s) => [...s.text.matchAll(/\bemergency: '([^']+)'/g)].map((m) => m[1]!))
    expect(used.length).toBeGreaterThan(0)
    expect(used.filter((kind) => !(EMERGENCY_KINDS as readonly string[]).includes(kind))).toEqual([])
  })

  it('raises each reserved kind somewhere besides the frame', () => {
    const raisers = all.filter((s) => s.path !== 'v2/frame.tsx')
    expect(EMERGENCY_KINDS.filter((k) => !raisers.some((s) => s.text.includes(`'${k}'`)))).toEqual([])
  })
})
