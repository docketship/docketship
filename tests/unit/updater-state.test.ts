import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { readUpdaterState, UPDATER_STATE_FILE, writeUpdaterState, type UpdaterState } from '../../src/producer/common/updater-state.js'
import { updaterStatusFor } from '../../src/cli/commands/verify-live.js'
import { realTmpDir } from '../helpers/tmp.js'

const SHA = '687d1774c0ffee1234567890abcdef1234567890'
const OLD = 'a317ee2000000000000000000000000000000000'
const dir = (): string => realTmpDir('updater-state-')
const state = (phase: UpdaterState['phase'], target: string, live: string | null = OLD, error?: string): UpdaterState => ({
  phase,
  target,
  live,
  at: '2026-10-10T12:00:00.000Z',
  ...(error === undefined ? {} : { error }),
})

describe('updater state file', () => {
  it('reads back what was written', () => {
    const d = dir()
    const written = state('failed', SHA, OLD, 'ERR_PNPM_X')
    writeUpdaterState(d, written)
    expect(readUpdaterState(d)).toEqual(written)
  })

  it('reads null when the file is missing, not JSON, or not a state', () => {
    const d = dir()
    expect(readUpdaterState(d)).toBeNull()
    writeFileSync(join(d, UPDATER_STATE_FILE), '{not json')
    expect(readUpdaterState(d)).toBeNull()
    writeFileSync(join(d, UPDATER_STATE_FILE), JSON.stringify({ phase: 'sleeping', target: SHA }))
    expect(readUpdaterState(d)).toBeNull()
  })
})

describe('updaterStatusFor', () => {
  const noAncestor = async (): Promise<boolean> => false

  it('is unknown without a state', async () => {
    expect(await updaterStatusFor(SHA, null, noAncestor)).toEqual({ kind: 'unknown' })
  })

  it('is queued when neither the target nor the live build contains the sha', async () => {
    expect(await updaterStatusFor(SHA, state('live', OLD, OLD), noAncestor)).toMatchObject({ kind: 'queued', target: OLD })
  })

  it('is the target phase when the target is the sha, by full or short sha', async () => {
    expect(await updaterStatusFor(SHA, state('building', SHA), noAncestor)).toMatchObject({ kind: 'building' })
    expect(await updaterStatusFor(SHA.slice(0, 7), state('restarting', SHA), noAncestor)).toMatchObject({ kind: 'restarting' })
    expect(await updaterStatusFor(SHA, state('failed', SHA, OLD, 'boom'), noAncestor)).toMatchObject({ kind: 'failed', error: 'boom' })
  })

  it('is ci-red, with the recorded text, for a target whose gate failed', async () => {
    expect(await updaterStatusFor(SHA, state('ci-red', SHA, OLD, 'gate failed'), noAncestor)).toMatchObject({ kind: 'ci-red', target: SHA, live: OLD, error: 'gate failed' })
  })

  it('is live when the live build is the sha or descends from it, even while a newer target builds', async () => {
    expect(await updaterStatusFor(SHA, state('live', SHA, SHA), noAncestor)).toMatchObject({ kind: 'live' })
    const newer = 'f'.repeat(40)
    const descends = async (a: string, d: string): Promise<boolean> => a === SHA && d === OLD
    expect(await updaterStatusFor(SHA, state('building', newer, OLD), descends)).toMatchObject({ kind: 'live' })
  })

  it('is waiting while the quiet period runs for a target that is the sha or a descendant (#575)', async () => {
    expect(await updaterStatusFor(SHA, state('waiting', SHA), noAncestor)).toMatchObject({ kind: 'waiting', target: SHA })
    const descends = async (a: string, d: string): Promise<boolean> => a === SHA && d === 'f'.repeat(40)
    expect(await updaterStatusFor(SHA, state('waiting', 'f'.repeat(40)), descends)).toMatchObject({ kind: 'waiting' })
  })

  it('is unchanged when the target is the sha and the updater skipped its restart as docs-only (#575)', async () => {
    expect(await updaterStatusFor(SHA, state('unchanged', SHA), noAncestor)).toMatchObject({ kind: 'unchanged', target: SHA, live: OLD })
  })

  it('is queued when the ancestry check throws', async () => {
    const throws = async (): Promise<boolean> => {
      throw new Error('bad object')
    }
    expect(await updaterStatusFor(SHA, state('building', OLD), throws)).toMatchObject({ kind: 'queued' })
  })
})
