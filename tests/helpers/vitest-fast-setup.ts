// Vitest setup file of the `unit-fast` project (isolate: false). A worker keeps module state and expect's state between test files, so each file starts from
// the values a fresh worker would give it.
import { expect } from 'vitest'
import { installTestOwner } from './test-owner.js'

// tests/helpers/tmp.ts reads currentTestName to tell a per-test directory from a per-file one. The name still names the last test of the previous file when the
// next file runs its describe-level code, and a directory made there was removed after the file's first test.
expect.setState({ currentTestName: undefined })
// test-owner.ts installs the owner once, when the module first loads; a file that calls setOwner left its owner to every later file in the worker.
installTestOwner()
