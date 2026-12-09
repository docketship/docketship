// #1601: a vitest setup file, loaded only when DOCKETSHIP_TEST_CACHE_RUN_DIR is set. Writes one worker record per test file.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll } from 'vitest'
import { finishRecording, startRecording } from './test-cache-recorder.js'
import { RUN_DIR_ENV, recordFileName } from './test-cache.js'

const runDir = process.env[RUN_DIR_ENV]
const worker = (globalThis as { __vitest_worker__?: { filepath?: string } }).__vitest_worker__
if (runDir && worker?.filepath) {
  const test = worker.filepath
  const write = writeFileSync
  startRecording(test)
  afterAll(() => {
    const record = finishRecording()
    if (record) write(join(runDir, recordFileName(test)), JSON.stringify(record))
  })
}
