// docketship#952: the repro brief names the feature file whose `## Covers` line matches the defect's title. The matcher is pure; reading the files is the caller's job.
import { describe, expect, it } from 'vitest'
import { featureEntryFor } from '../../src/verify/feature-entry.js'

const files = [
  { file: 'triage-rows.md', text: '# Triage rows\n\n## Covers\n\n- actions: snooze, close, mark-reviewed\n' },
  { file: 'work-graph.md', text: '# Work graph\n\n## Covers\n\n- subcommands: doctor, mirror\n' },
  { file: 'start-thread.md', text: '# Start a thread\n\n## Covers\n\n- actions: start, start-new, thread-on-this\n' },
]

describe('featureEntryFor', () => {
  it('names the file whose covered action appears in the title, ignoring case', () => {
    expect(featureEntryFor('Snooze does nothing on a ready row', files)).toBe('triage-rows.md')
  })

  it('reads a hyphenated op as the words it spells', () => {
    expect(featureEntryFor('Mark reviewed leaves the row in needs-you', files)).toBe('triage-rows.md')
  })

  it('matches a covered subcommand', () => {
    expect(featureEntryFor('docketship doctor prints nothing', files)).toBe('work-graph.md')
  })

  it('matches whole words only, so "restart" does not match "start"', () => {
    expect(featureEntryFor('The restart banner is wrong', files)).toBeNull()
  })

  it('returns null when no Covers line matches', () => {
    expect(featureEntryFor('The page crashes', files)).toBeNull()
  })

  it('prefers the file with the longest matching entry when several match', () => {
    expect(featureEntryFor('Start new on a closed row and snooze', files)).toBe('start-thread.md')
  })

  it('ignores a file with no Covers lines', () => {
    expect(featureEntryFor('the readme says snooze', [{ file: 'README.md', text: '# Docketship feature map' }])).toBeNull()
  })
})
