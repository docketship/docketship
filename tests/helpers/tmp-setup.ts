// #1433: a vitest setup file. Removes the directories tests/helpers/tmp.ts made, so no test file cleans up its own.
import { afterAll, afterEach } from 'vitest'
import { removeFileTmpDirs, removeTestTmpDirs } from './tmp.js'

afterEach(removeTestTmpDirs)
afterAll(removeFileTmpDirs)
