import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { JsonMapStore } from '../../src/state/json-map-store.js'
import { tmpDir } from '../helpers/tmp.js'

const open = (path: string, warn: (message: string) => void = () => undefined) => new JsonMapStore(path, z.number(), warn)

describe('JsonMapStore (#1409)', () => {
  it('reads a missing file as empty', () => {
    expect(open(join(tmpDir('json-map-'), 'a.json')).all()).toEqual({})
  })

  it('writes a set value to the file and reads it back through a fresh instance', () => {
    const path = join(tmpDir('json-map-'), 'a.json')
    open(path).set('x', 1)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ x: 1 })
    expect(open(path).get('x')).toBe(1)
  })

  it('delete reports whether the key was there and rewrites the file only then', () => {
    const path = join(tmpDir('json-map-'), 'a.json')
    const store = open(path)
    expect(store.delete('x')).toBe(false)
    expect(existsSync(path)).toBe(false)
    store.set('x', 1)
    expect(store.delete('x')).toBe(true)
    expect(open(path).all()).toEqual({})
  })

  it('retain drops the keys keep rejects and leaves the file alone when none is dropped', () => {
    const path = join(tmpDir('json-map-'), 'a.json')
    const store = open(path)
    store.set('a', 1)
    store.set('b', 2)
    const before = readFileSync(path, 'utf8')
    store.retain(() => true)
    expect(readFileSync(path, 'utf8')).toBe(before)
    store.retain((key) => key === 'b')
    expect(open(path).all()).toEqual({ b: 2 })
  })

  it('sets aside a file whose values fail the schema, warns, and starts empty', () => {
    const path = join(tmpDir('json-map-'), 'a.json')
    writeFileSync(path, JSON.stringify({ a: 'not a number' }))
    const warnings: string[] = []
    expect(open(path, (message) => warnings.push(message)).all()).toEqual({})
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(path)
    expect(existsSync(path)).toBe(false)
  })
})
