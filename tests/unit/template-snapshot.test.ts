import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { snapshotTemplates } from '../../src/templates/templates.js'
import { tmpDir } from '../helpers/tmp.js'

describe('snapshotTemplates', () => {
  it('keeps rendering the text it read when a rebuild rewrites the file afterwards', () => {
    const dir = tmpDir('tmpl-snap-')
    writeFileSync(join(dir, 'a.md'), 'old {{x}}\n')
    const read = snapshotTemplates(dir)
    writeFileSync(join(dir, 'a.md'), 'new {{x}} {{settle}}\n')
    expect(read('a.md')).toBe('old {{x}}\n')
  })
})
