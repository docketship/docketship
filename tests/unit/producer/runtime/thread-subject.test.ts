// INBOX-11: picker.db busy timeout.
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { openSnapshotStore } from '../../../../src/producer/runtime/storage.js'
import { tmpDir } from '../../../helpers/tmp.js'

describe('picker.db', () => {
  it('opens with a 250 ms busy timeout so a locked write waits instead of throwing at once', () => {
    const db = openSnapshotStore(join(tmpDir('ts-'), 'picker.db'))
    expect(db.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 250 })
    db.close()
  })
})
