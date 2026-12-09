// docketship#951: `verify-daily` sorts each mapped feature into pass, drift (the map is wrong), harness (the driver cannot reach the
// behavior) or regression (the map and the driver are fine and the picker fails the journey).
import { describe, expect, it } from 'vitest'
import type { DriveSnapshot } from '../../src/sandbox/drive-snapshot.js'
import { classifyFeatures, escapedDefects, regressionBody, regressionMarker } from '../../src/verify/daily.js'

const feature = (name: string, covers: string, journeys: string): { feature: string; text: string } => ({
  feature: name,
  text: `# ${name}\n\n## Covers\n\n${covers}\n\n## Journeys\n\n${journeys}\n\n## End state\n\nRows render.\n`,
})

const snapshot: DriveSnapshot = {
  url: 'http://127.0.0.1:8974/',
  rows: [{ key: 'story:acme/widgets#5', id: '#5', title: 'A story', state: 'Ready', section: 'you:ready', actions: [{ op: 'start', text: 'Start', disabled: false }] }],
  banners: [],
}
const source = { actions: ['start', 'stop'], subcommands: ['serve', 'drive'] }

describe('classifyFeatures', () => {
  it('passes a feature whose journeys all hold on the snapshot', () => {
    const results = classifyFeatures({ features: [feature('start-thread', '- actions: start', '- start-offered: rows >= 1; action start')], source, snapshot })
    expect(results).toEqual([{ feature: 'start-thread', verdict: 'pass', detail: 'start-thread/start-offered' }])
  })

  it('reports a regression when a journey check fails on a page the driver read', () => {
    const [result] = classifyFeatures({ features: [feature('steer-thread', '- actions: stop', '- stop-offered: action stop')], source, snapshot })
    expect(result).toMatchObject({ feature: 'steer-thread', verdict: 'regression' })
    expect(result?.detail).toContain('steer-thread/stop-offered')
    expect(result?.detail).toContain('no row offers the stop action')
  })

  it('reports drift when the file covers an action the picker no longer has', () => {
    const [result] = classifyFeatures({ features: [feature('old-feature', '- actions: vanished', '- rows: rows >= 1')], source, snapshot })
    expect(result).toMatchObject({ feature: 'old-feature', verdict: 'drift' })
    expect(result?.detail).toContain('vanished')
  })

  it('reports drift when the file covers a subcommand the CLI no longer has', () => {
    const [result] = classifyFeatures({ features: [feature('cli', '- subcommands: serve, gone', '- rows: rows >= 1')], source, snapshot })
    expect(result).toMatchObject({ verdict: 'drift' })
    expect(result?.detail).toContain('gone')
  })

  it('reports drift when a Journeys bullet is not in the read-only grammar', () => {
    const [result] = classifyFeatures({ features: [feature('start-thread', '- actions: start', '- go: click #5 start')], source, snapshot })
    expect(result).toMatchObject({ verdict: 'drift' })
    expect(result?.detail).toContain('click #5 start')
  })

  it('reports a harness gap when the driver could not read the page, and drift still wins over it', () => {
    const results = classifyFeatures({
      features: [feature('start-thread', '- actions: start', '- start-offered: action start'), feature('old-feature', '- actions: vanished', '- rows: rows >= 1')],
      source,
      snapshot: { error: 'Chromium is missing' },
    })
    expect(results.map((r) => [r.feature, r.verdict])).toEqual([['start-thread', 'harness'], ['old-feature', 'drift']])
    expect(results[0]?.detail).toContain('Chromium is missing')
  })

  it('reports a harness gap for a feature with no journey, because the driver has nothing to run', () => {
    const [result] = classifyFeatures({ features: [{ feature: 'bare', text: '# bare\n\n## Covers\n\n- actions: start\n' }], source, snapshot })
    expect(result).toMatchObject({ feature: 'bare', verdict: 'harness' })
    expect(result?.detail).toContain('no journey')
  })
})

describe('regressionMarker and regressionBody', () => {
  it('names one marker per feature, and the body carries that marker and the failing journey', () => {
    expect(regressionMarker('start-thread')).toBe('<!-- verify-daily:start-thread -->')
    const body = regressionBody({ feature: 'start-thread', verdict: 'regression', detail: 'start-thread/start-offered: no row offers the start action' }, 'abc1234')
    expect(body).toContain(regressionMarker('start-thread'))
    expect(body).toContain('abc1234')
    expect(body).toContain('no row offers the start action')
  })
})

describe('escapedDefects', () => {
  const DAY = 24 * 60 * 60_000
  const at = (days: number): string => new Date(Date.parse('2026-10-31T00:00:00Z') - days * DAY).toISOString()
  const pr = (number: number, title: string, body: string, days: number) => ({ number, title, body, mergedAt: at(days) })

  it('counts a fix: PR merged within 7 days after the story PR whose number or issue it names', () => {
    const merged = [
      pr(100, 'feat(audit): a digest measure', 'Closes #90', 5),
      pr(110, 'fix(audit): the measure counts a closed row (#90)', 'Fixes the miscount from #90.', 1),
    ]
    expect(escapedDefects(merged, { since: at(2), until: at(0) })).toEqual([{ fix: 110, story: 100 }])
  })

  it('ignores a fix merged more than 7 days after the story, and a fix outside the window', () => {
    const merged = [
      pr(100, 'feat(audit): a digest measure', 'Closes #90', 20),
      pr(110, 'fix(audit): late fix (#90)', 'About #90.', 1),
      pr(120, 'fix(audit): old fix (#100)', 'Names #100.', 12),
    ]
    expect(escapedDefects(merged, { since: at(2), until: at(0) })).toEqual([])
  })

  it('does not count a fix: PR for naming itself, or a fix: PR that names no story', () => {
    const merged = [pr(130, 'fix(audit): standalone (#130)', 'No other reference.', 1)]
    expect(escapedDefects(merged, { since: at(2), until: at(0) })).toEqual([])
  })
})
