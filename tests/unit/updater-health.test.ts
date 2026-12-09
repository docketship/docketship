import { describe, expect, it } from 'vitest'
import { writeUpdaterTick } from '../../src/producer/common/updater-state.js'
import { readUpdaterTick } from '../helpers/updater-tick.js'
import { tmpDir } from '../helpers/tmp.js'

const NOW = Date.parse('2026-10-28T14:00:00.000Z')
const ago = (ms: number): string => new Date(NOW - ms).toISOString()

describe('updater tick file', () => {
  it('round-trips a failed tick and reads a missing file as null', () => {
    const dir = tmpDir('tick-')
    expect(readUpdaterTick(dir)).toBeNull()
    writeUpdaterTick(dir, { at: ago(0), error: 'git fetch origin develop failed: timed out after 30000ms' })
    expect(readUpdaterTick(dir)).toEqual({ at: ago(0), error: 'git fetch origin develop failed: timed out after 30000ms' })
  })
})

